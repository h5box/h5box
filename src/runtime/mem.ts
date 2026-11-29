// Access to a process's linear memory from the runtime (the JavaScript side of
// a process worker).

import { decodeOsBytes, encodeOsBytes } from '../shared/codec.ts';

export class Mem {
  readonly memory: WebAssembly.Memory;
  u8!: Uint8Array;
  dv!: DataView;
  i32!: Int32Array;
  private buffer: ArrayBufferLike | null = null;

  constructor(memory: WebAssembly.Memory) {
    this.memory = memory;
    this.refresh();
  }

  /** Re-creates the views if the memory has grown. */
  refresh(): void {
    const buf = this.memory.buffer;
    if (buf !== this.buffer) {
      this.buffer = buf;
      this.u8 = new Uint8Array(buf);
      this.dv = new DataView(buf);
      this.i32 = new Int32Array(buf);
    }
  }

  get size(): number {
    return this.u8.byteLength;
  }

  u32(ptr: number): number {
    return this.dv.getUint32(ptr, true);
  }
  i32at(ptr: number): number {
    return this.dv.getInt32(ptr, true);
  }
  u16(ptr: number): number {
    return this.dv.getUint16(ptr, true);
  }
  i16(ptr: number): number {
    return this.dv.getInt16(ptr, true);
  }
  u64(ptr: number): bigint {
    return this.dv.getBigUint64(ptr, true);
  }
  i64(ptr: number): bigint {
    return this.dv.getBigInt64(ptr, true);
  }
  /** Reads a 64-bit integer as a JS number (exact up to 2^53). */
  i64n(ptr: number): number {
    return Number(this.dv.getBigInt64(ptr, true));
  }

  setU8(ptr: number, v: number): void {
    this.u8[ptr] = v;
  }
  setU16(ptr: number, v: number): void {
    this.dv.setUint16(ptr, v, true);
  }
  setI32(ptr: number, v: number): void {
    this.dv.setInt32(ptr, v, true);
  }
  setU32(ptr: number, v: number): void {
    this.dv.setUint32(ptr, v, true);
  }
  setI64(ptr: number, v: number | bigint): void {
    this.dv.setBigInt64(ptr, typeof v === 'bigint' ? BigInt.asIntN(64, v) : BigInt(Math.trunc(v)), true);
  }
  setU64(ptr: number, v: number | bigint): void {
    this.dv.setBigUint64(ptr, typeof v === 'bigint' ? BigInt.asUintN(64, v) : BigInt.asUintN(64, BigInt(Math.trunc(v))), true);
  }

  bytes(ptr: number, len: number): Uint8Array {
    return this.u8.subarray(ptr, ptr + len);
  }

  zero(ptr: number, len: number): void {
    this.u8.fill(0, ptr, ptr + len);
  }

  /** Reads a NUL-terminated string. */
  cstr(ptr: number): string {
    const u8 = this.u8;
    let end = ptr;
    let ascii = true;
    const limit = u8.byteLength;
    while (end < limit && u8[end] !== 0) {
      if (u8[end] >= 0x80) ascii = false;
      end++;
    }
    // Longer, as UTF-8 below: apply() would pass more arguments than V8 takes (about 125 K; K30).
    if (ascii && end - ptr <= 0x10000) {
      const n = end - ptr;
      if (n < 128) {
        let s = '';
        for (let i = ptr; i < end; i++) s += String.fromCharCode(u8[i]);
        return s;
      }
      return String.fromCharCode.apply(null, u8.subarray(ptr, end) as unknown as number[]);
    }
    return decodeOsBytes(u8.subarray(ptr, end));
  }

  /** Reads a NULL-terminated array of string pointers (argv / envp). */
  cstrArray(ptr: number): string[] {
    const out: string[] = [];
    if (ptr === 0) return out;
    for (;;) {
      const p = this.u32(ptr);
      if (p === 0) break;
      out.push(this.cstr(p));
      ptr += 4;
    }
    return out;
  }

  /**
   * Writes `s` as a NUL-terminated string into a buffer of `max` bytes.
   * Returns the number of bytes written (including the NUL) or -1 if it
   * does not fit.
   */
  writeCstr(ptr: number, s: string, max: number): number {
    const bytes = encodeOsBytes(s);
    if (bytes.byteLength + 1 > max) return -1;
    this.u8.set(bytes, ptr);
    this.u8[ptr + bytes.byteLength] = 0;
    return bytes.byteLength + 1;
  }
}
