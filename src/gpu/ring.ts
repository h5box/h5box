// The command ring (docs/gui.md, OpenGL ES → WebGL 2 桥与命令环): where a thread of a process that uses OpenGL ES puts its calls for its GPU
// worker, in the process's own linear memory. The process's GL and EGL library (tools/toolchain/gles) writes
// commands and rings the bell; the GPU worker (worker.ts) reads them in order and answers the ones the process
// waits for. Nothing here is trusted: the worker reads only within the ring it was given and ends it at the first
// command that does not make sense.
//
//   base + 0    header, 64 bytes, 16 words:
//                 HEAD     bytes written, ever (mod 2^32): the writer's (it may tell them in batches: the C library
//                          every 4 KiB and whenever it rings)
//                 TAIL     bytes read, ever: the reader's (told every eighth of the ring and when it stops reading);
//                          the writer waits on it for room (futex)
//                 BELL     the doorbell: the writer adds 1 and wakes the reader when it wants commands carried out
//                 REPLY    where TAIL stood after the last command that answers: the writer waits on it (futex)
//                 SIZE     bytes of commands, a power of two from MIN_SIZE to MAX_SIZE
//                 STATE    OK, or LOST (the reader went: the GPU worker or its process's session ended; the kernel sets it)
//                 MAGIC, VERSION   RING_MAGIC and RING_VERSION, as the writer made it
//                 RESULT   8 words: what the last command that answers gave
//   base + 64   the commands: each a header word, op | words << 16 (its length in 4-byte words, the header
//               included), then its arguments, 4-byte words, inline data padded to 4. A command never wraps:
//               where one would not fit before the end, a PAD (op 0; its length does not count) says the rest is
//               empty, and it starts at the beginning.

export const RING_MAGIC = 0x52473548; // 'H5GR'
export const RING_VERSION = 1;
export const HEADER_BYTES = 64;
export const MIN_SIZE = 4096;
export const MAX_SIZE = 16 << 20;
/** Header words. */
export const HEAD = 0;
export const TAIL = 1;
export const BELL = 2;
export const REPLY = 3;
export const SIZE = 4;
export const STATE = 5;
export const MAGIC = 6;
export const VERSION = 7;
export const RESULT = 8;
export const RESULT_WORDS = 8;
/** STATE's values. */
export const STATE_OK = 0;
export const STATE_LOST = 1;
/** The op that fills a ring's end. */
export const PAD = 0;
/** The longest command, in words (its header's 16 bits). */
export const MAX_WORDS = 0xffff;

/** Why a ring cannot be read: a header that is not a ring's, or a command that makes no sense. */
export class RingError extends Error {
  override name = 'RingError';
}

/** Whether `err` is a RingError: by its name, as gpu.webgpu.js is a bundle of its own, with its own copy of the class. */
export const isRingError = (err: unknown): err is RingError => err instanceof Error && err.name === 'RingError';

/** Whether `size` is a ring's size. */
export const validSize = (size: number): boolean => size >= MIN_SIZE && size <= MAX_SIZE && (size & (size - 1)) === 0;

/** A command as the reader sees it: its op, and its arguments, words from `at` (an index into `i32`, and `f32`) for `words`. */
export interface Command {
  op: number;
  at: number;
  words: number;
}

/**
 * The reading end of a ring at `base` of `buffer` (the process's memory as it was when the ring was given; a ring
 * stays where it was as memory grows). Checks the header once; next() gives each command in turn, done() lets the
 * writer have the room.
 */
export class RingReader {
  readonly base: number;
  readonly size: number;
  readonly i32: Int32Array;
  readonly f32: Float32Array;
  readonly u8: Uint8Array;
  /** Index of the header in i32, and of the first command word. */
  private readonly h: number;
  private readonly data: number;
  private tail: number;
  /** HEAD as last read: next() reads it again only once it has read up to it. */
  private head: number;
  /** TAIL as last told the writer (done()): next() tells it again every eighth of the ring, so that it writes on meanwhile. */
  private told: number;
  /** What next() gives: the same object each time (a command a second is not allocated for). */
  private readonly command: Command = { op: 0, at: 0, words: 0 };
  /** Commands read, ever (the GPU worker's numbers). */
  commands = 0;

  constructor(buffer: ArrayBufferLike, base: number) {
    if (!Number.isInteger(base) || base < 0 || base % HEADER_BYTES !== 0 || base + HEADER_BYTES > buffer.byteLength) throw new RingError(`no ring at ${base}: not a 64-byte boundary within the memory`);
    this.i32 = new Int32Array(buffer);
    this.f32 = new Float32Array(buffer);
    this.u8 = new Uint8Array(buffer);
    this.base = base;
    this.h = base >>> 2;
    const size = this.i32[this.h + SIZE] >>> 0;
    if (this.i32[this.h + MAGIC] !== RING_MAGIC) throw new RingError(`no ring at ${base}: not its magic number`);
    if (this.i32[this.h + VERSION] !== RING_VERSION) throw new RingError(`the ring at ${base} is of version ${this.i32[this.h + VERSION]}, not ${RING_VERSION}`);
    if (!validSize(size) || base + HEADER_BYTES + size > buffer.byteLength) throw new RingError(`the ring at ${base} has an invalid size ${size}`);
    this.size = size;
    this.data = this.h + HEADER_BYTES / 4;
    this.tail = this.i32[this.h + TAIL] >>> 0;
    this.head = this.tail;
    this.told = this.tail;
  }

  /** Words of commands written and not read yet. */
  pending(): number {
    return ((Atomics.load(this.i32, this.h + HEAD) - this.tail) >>> 0) / 4;
  }

  /** The next command, if one was written (PADs are skipped), until next() is called again; RingError for one that makes no sense. */
  next(): Command | null {
    // The command before is done with: the room of a long batch goes back to the writer as it is read, not at its end.
    if ((this.tail - this.told) >>> 0 >= this.size >>> 3) this.done();
    for (;;) {
      let avail = (this.head - this.tail) >>> 0;
      if (avail === 0) {
        this.head = Atomics.load(this.i32, this.h + HEAD) >>> 0;
        avail = (this.head - this.tail) >>> 0;
        if (avail === 0) return null;
      }
      if (avail % 4 || avail > this.size) throw new RingError(`the ring's head is ${avail} bytes ahead of its tail`);
      const off = this.tail & (this.size - 1);
      const header = this.i32[this.data + off / 4];
      const op = header & 0xffff;
      const words = header >>> 16;
      if (op === PAD) {
        if (this.size - off > avail) throw new RingError(`padding at ${off} with ${avail} bytes written`);
        this.tail = (this.tail + this.size - off) >>> 0;
        continue;
      }
      if (words === 0 || words * 4 > avail || off + words * 4 > this.size) throw new RingError(`a command of ${words} words at ${off} (op ${op}, ${avail} bytes written)`);
      const c = this.command;
      c.op = op;
      c.at = this.data + off / 4 + 1;
      c.words = words - 1;
      return c;
    }
  }

  /** Past command `c` (its words may be written over from now on, once done() says so). */
  advance(c: Command): void {
    this.tail = (this.tail + (c.words + 1) * 4) >>> 0;
    this.commands++;
  }

  /** Bytes read, ever (mod 2^32: the GPU worker's numbers). */
  get read(): number {
    return this.tail;
  }

  /** The writer may use the room of what was read; wakes it if it waits for room. */
  done(): void {
    this.told = this.tail;
    if ((Atomics.load(this.i32, this.h + TAIL) >>> 0) === this.tail) return;
    Atomics.store(this.i32, this.h + TAIL, this.tail | 0);
    Atomics.notify(this.i32, this.h + TAIL);
  }

  /** Answers the command just read (advance()d): `result` in RESULT (the rest 0), then REPLY = where the tail is, and the writer woken. */
  answer(result: ArrayLike<number> = []): void {
    for (let i = 0; i < RESULT_WORDS; i++) this.i32[this.h + RESULT + i] = i < result.length ? result[i] | 0 : 0;
    this.done();
    Atomics.store(this.i32, this.h + REPLY, this.tail | 0);
    Atomics.notify(this.i32, this.h + REPLY);
  }

  /** The doorbell's count now: what the reader waits on to change. */
  bell(): number {
    return Atomics.load(this.i32, this.h + BELL);
  }

  /** Index of the BELL word in i32 (to wait on it). */
  get bellIndex(): number {
    return this.h + BELL;
  }

  /** Whether the kernel (or worker) has marked this ring lost. */
  get lost(): boolean {
    return Atomics.load(this.i32, this.h + STATE) !== STATE_OK;
  }

  /** The reader goes: the writer's waits end (it reads STATE). */
  lose(): void {
    loseRing(this.i32.buffer, this.base);
  }
}

/** Marks the ring at `base` of `buffer` LOST and wakes its writer (the kernel, when a session ends): nothing is read. */
export function loseRing(buffer: ArrayBufferLike, base: number): void {
  const i32 = new Int32Array(buffer);
  const h = base >>> 2;
  if (base < 0 || base + HEADER_BYTES > buffer.byteLength) return;
  Atomics.store(i32, h + STATE, STATE_LOST);
  // A changed value wakes a waiter whose futex compares it; notify alone may come between its load and its wait. BELL:
  // a process's wait on its event ring (webgpu.h's WaitAny) sleeps on it.
  for (const w of [REPLY, TAIL, BELL]) {
    Atomics.xor(i32, h + w, 0x40000000);
    Atomics.notify(i32, h + w);
  }
}

/**
 * The writing end, as the C library has it (tools/toolchain/gles/ring.c): for tests, and for measuring without a
 * program. Writes commands, rings the bell, waits (Atomics.wait: a worker) for an answer.
 */
export class RingWriter {
  readonly i32: Int32Array;
  readonly f32: Float32Array;
  readonly base: number;
  readonly size: number;
  private readonly h: number;
  private readonly data: number;

  constructor(buffer: ArrayBufferLike, base: number, size: number) {
    if (!validSize(size)) throw new RangeError(`invalid ring size ${size}`);
    this.i32 = new Int32Array(buffer);
    this.f32 = new Float32Array(buffer);
    this.base = base;
    this.size = size;
    this.h = base >>> 2;
    this.data = this.h + HEADER_BYTES / 4;
    this.i32.fill(0, this.h, this.h + HEADER_BYTES / 4);
    this.i32[this.h + SIZE] = size;
    this.i32[this.h + MAGIC] = RING_MAGIC;
    this.i32[this.h + VERSION] = RING_VERSION;
  }

  get lost(): boolean {
    return Atomics.load(this.i32, this.h + STATE) !== STATE_OK;
  }

  /** Room for `bytes` at the head, waiting for the reader (with `wait`, else false if there is none). */
  private room(bytes: number, wait: boolean): boolean {
    for (;;) {
      const head = this.i32[this.h + HEAD] >>> 0;
      const tail = Atomics.load(this.i32, this.h + TAIL);
      if (this.size - ((head - tail) >>> 0) >= bytes) return true;
      if (!wait || this.lost) return false;
      this.ring();
      Atomics.wait(this.i32, this.h + TAIL, tail, 10);
    }
  }

  /**
   * Writes command `op` with `args` (numbers: whole ones as 32-bit words; `floats` says which are floats) and
   * `bytes` after them (padded); false if the ring is lost or, without `wait`, full.
   */
  put(op: number, args: number[] = [], bytes?: Uint8Array, floats: number[] = [], wait = true): boolean {
    const words = 1 + args.length + Math.ceil((bytes?.byteLength ?? 0) / 4);
    if (words > MAX_WORDS || words * 4 > this.size) throw new RangeError(`a command of ${words} words`);
    let head = this.i32[this.h + HEAD] >>> 0;
    const off = head & (this.size - 1);
    if (off + words * 4 > this.size) {
      if (!this.room(this.size - off, wait)) return false;
      this.i32[this.data + off / 4] = PAD;
      head = (head + this.size - off) >>> 0;
      Atomics.store(this.i32, this.h + HEAD, head | 0);
    }
    if (!this.room(words * 4, wait)) return false;
    const at = this.data + (head & (this.size - 1)) / 4;
    args.forEach((v, i) => {
      if (floats.includes(i)) this.f32[at + 1 + i] = v;
      else this.i32[at + 1 + i] = v | 0;
    });
    if (bytes) new Uint8Array(this.i32.buffer, (at + 1 + args.length) * 4, bytes.byteLength).set(bytes);
    this.i32[at] = op | (words << 16);
    Atomics.store(this.i32, this.h + HEAD, (head + words * 4) | 0);
    return true;
  }

  /** Rings the bell: the reader carries out what was written. */
  ring(): void {
    Atomics.add(this.i32, this.h + BELL, 1);
    Atomics.notify(this.i32, this.h + BELL);
  }

  /** Rings and waits for the answer to the last command written; its RESULT words, or null if the ring was lost. */
  wait(ms = Infinity): Int32Array | null {
    const head = this.i32[this.h + HEAD];
    this.ring();
    const end = performance.now() + ms;
    for (;;) {
      const reply = Atomics.load(this.i32, this.h + REPLY);
      if (reply === head) return this.i32.slice(this.h + RESULT, this.h + RESULT + RESULT_WORDS);
      if (this.lost || performance.now() >= end) return null;
      Atomics.wait(this.i32, this.h + REPLY, reply, 10);
    }
  }
}
