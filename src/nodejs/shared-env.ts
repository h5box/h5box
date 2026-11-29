// SharedArrayBuffer-backed environment variable table for worker_threads.SHARE_ENV.
//
// Layout:
//   Header (Int32Array, 8 words = 32 bytes):
//     [0] H_LOCK   write-lock owner tid (0 = unlocked; >0 = holding thread's kernel tid)
//     [1] H_SEQ    seqlock sequence counter (even = committed; odd = write/resize in progress)
//     [2] H_ACTIVE committed payload buffer index (0 or 1)
//     [3] H_CAP    byte capacity of each payload buffer
//     [4] H_LEN0   byte length of payload buffer 0
//     [5] H_LEN1   byte length of payload buffer 1
//   Payload:
//     Buffer 0: [HEADER_BYTES, HEADER_BYTES + H_CAP)
//     Buffer 1: [HEADER_BYTES + H_CAP, HEADER_BYTES + 2 * H_CAP)
//     Each buffer stores NUL-separated UTF-8 "KEY=VALUE" entries.
//
// Readers use the seqlock without taking H_LOCK. Writers always stage into the
// inactive buffer and flip H_ACTIVE only after the staged buffer and its length
// are complete, so H_ACTIVE remains consistent even if a writer is killed via
// Worker.terminate() at any point. If an owner thread dies while holding H_LOCK,
// either a reader seeing an odd H_SEQ or the next writer checks liveness via the
// process WakeTable and reclaims H_LOCK without deadlocking.

import { utf8Decode, utf8Encode } from './bindings/buffer.ts';

const H_LOCK = 0;
const H_SEQ = 1;
const H_ACTIVE = 2;
const H_CAP = 3;
const H_LEN0 = 4;
const H_LEN1 = 5;
const HEADER_BYTES = 32;
const INITIAL_SLOT_BYTES = 32 * 1024;
const MAX_SLOT_BYTES = 4 * 1024 * 1024;

const objectKeys = Object.keys;
const defineProp = Object.defineProperty;

function setOwn(target: Record<string, string>, key: string, value: string): void {
  defineProp(target, key, { value, writable: true, enumerable: true, configurable: true });
}

export class SharedEnv {
  readonly sab: SharedArrayBuffer;
  private readonly hdr: Int32Array;
  private readonly bytes: Uint8Array;
  private readonly isAlive: (tid: number) => boolean;
  private readonly tid: number;
  private version = -1;

  constructor(
    sab: SharedArrayBuffer,
    isAlive: (tid: number) => boolean,
    tid: number,
    initial?: Record<string, string>,
  ) {
    this.sab = sab;
    this.hdr = new Int32Array(sab, 0, HEADER_BYTES / 4);
    this.bytes = new Uint8Array(sab);
    this.isAlive = isAlive;
    this.tid = tid > 0 ? tid : 1;
    if (initial) {
      Atomics.store(this.hdr, H_LOCK, 0);
      Atomics.store(this.hdr, H_SEQ, 0);
      Atomics.store(this.hdr, H_ACTIVE, 0);
      Atomics.store(this.hdr, H_CAP, INITIAL_SLOT_BYTES);
      Atomics.store(this.hdr, H_LEN0, 0);
      Atomics.store(this.hdr, H_LEN1, 0);
      this.lock();
      try {
        this.writeStore(initial);
        this.version = Atomics.load(this.hdr, H_SEQ);
      } finally {
        this.unlock();
      }
    }
  }

  static create(initial: Record<string, string>, isAlive: (tid: number) => boolean, tid: number): SharedEnv {
    const Sab = SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer;
    const sab = new Sab(HEADER_BYTES + 2 * INITIAL_SLOT_BYTES, {
      maxByteLength: HEADER_BYTES + 2 * MAX_SLOT_BYTES,
    });
    return new SharedEnv(sab, isAlive, tid, initial);
  }

  private lock(): void {
    let spins = 0;
    for (;;) {
      const prev = Atomics.compareExchange(this.hdr, H_LOCK, 0, this.tid);
      if (prev === 0) break;
      if (++spins >= 32) {
        if (!this.isAlive(prev)) {
          if (Atomics.compareExchange(this.hdr, H_LOCK, prev, this.tid) === prev) break;
        }
        spins = 0;
      }
    }
    const seq = Atomics.load(this.hdr, H_SEQ);
    if (seq & 1) Atomics.store(this.hdr, H_SEQ, (seq + 1) | 0);
  }

  private unlock(): void {
    Atomics.compareExchange(this.hdr, H_LOCK, this.tid, 0);
  }

  /** Reclaims H_LOCK and restores an even H_SEQ if a writer died mid-update or left an orphaned odd H_SEQ. */
  private reclaimIfDead(): void {
    const owner = Atomics.load(this.hdr, H_LOCK);
    if (owner !== 0 && this.isAlive(owner)) return;
    if (Atomics.compareExchange(this.hdr, H_LOCK, owner, this.tid) !== owner) return;
    try {
      const seq = Atomics.load(this.hdr, H_SEQ);
      if (seq & 1) Atomics.store(this.hdr, H_SEQ, (seq + 1) | 0);
    } finally {
      this.unlock();
    }
  }

  private encodeStore(store: Record<string, string>): Uint8Array {
    const keys = objectKeys(store);
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      parts.push(`${k}=${store[k]}`);
    }
    return utf8Encode(parts.join('\0'));
  }

  private writeStore(store: Record<string, string>): void {
    const encoded = this.encodeStore(store);
    if (encoded.length > MAX_SLOT_BYTES) {
      throw new RangeError('Shared process.env exceeded maximum size');
    }
    if (Atomics.load(this.hdr, H_LOCK) !== this.tid) return;
    let active = Atomics.load(this.hdr, H_ACTIVE);
    const cap = Atomics.load(this.hdr, H_CAP);
    let seq = Atomics.load(this.hdr, H_SEQ);

    if (encoded.length <= cap) {
      const nextBuf = active ^ 1;
      const off = HEADER_BYTES + (nextBuf === 0 ? 0 : cap);
      Atomics.store(this.hdr, H_SEQ, (seq + 1) | 0);
      this.bytes.set(encoded, off);
      if (Atomics.load(this.hdr, H_LOCK) !== this.tid) return;
      Atomics.store(this.hdr, nextBuf === 0 ? H_LEN0 : H_LEN1, encoded.length);
      Atomics.store(this.hdr, H_ACTIVE, nextBuf);
      Atomics.store(this.hdr, H_SEQ, (seq + 2) | 0);
      return;
    }

    const sab = this.sab as unknown as { growable?: boolean; grow(n: number): void };
    if (!sab.growable) throw new RangeError('Shared process.env exceeded maximum size');
    let newCap = cap * 2;
    while (newCap < encoded.length) newCap *= 2;
    if (newCap > MAX_SLOT_BYTES) newCap = MAX_SLOT_BYTES;
    sab.grow(HEADER_BYTES + 2 * newCap);

    // Ensure buffer 0 (fixed offset HEADER_BYTES) holds the current committed snapshot before changing H_CAP.
    if (active === 1) {
      const oldLen = Atomics.load(this.hdr, H_LEN1);
      Atomics.store(this.hdr, H_SEQ, (seq + 1) | 0);
      if (oldLen > 0) this.bytes.copyWithin(HEADER_BYTES, HEADER_BYTES + cap, HEADER_BYTES + cap + oldLen);
      if (Atomics.load(this.hdr, H_LOCK) !== this.tid) return;
      Atomics.store(this.hdr, H_LEN0, oldLen);
      Atomics.store(this.hdr, H_ACTIVE, 0);
      seq = (seq + 2) | 0;
      Atomics.store(this.hdr, H_SEQ, seq);
      active = 0;
    }

    // Buffer 1 at HEADER_BYTES + newCap is disjoint from [HEADER_BYTES, HEADER_BYTES + 2 * cap).
    Atomics.store(this.hdr, H_SEQ, (seq + 1) | 0);
    this.bytes.set(encoded, HEADER_BYTES + newCap);
    if (Atomics.load(this.hdr, H_LOCK) !== this.tid) return;
    Atomics.store(this.hdr, H_LEN1, encoded.length);
    Atomics.store(this.hdr, H_CAP, newCap);
    Atomics.store(this.hdr, H_ACTIVE, 1);
    Atomics.store(this.hdr, H_SEQ, (seq + 2) | 0);
  }

  private applyRaw(store: Record<string, string>, rawBytes: Uint8Array | null): void {
    const raw = rawBytes && rawBytes.length > 0 ? utf8Decode(rawBytes) : '';
    const oldKeys = objectKeys(store);
    for (let i = 0; i < oldKeys.length; i++) delete store[oldKeys[i]];
    if (raw.length > 0) {
      const entries = raw.split('\0');
      for (let i = 0; i < entries.length; i++) {
        const eq = entries[i].indexOf('=');
        if (eq > 0) setOwn(store, entries[i].slice(0, eq), entries[i].slice(eq + 1));
      }
    }
  }

  private loadLocked(store: Record<string, string>): void {
    const active = Atomics.load(this.hdr, H_ACTIVE);
    const cap = Atomics.load(this.hdr, H_CAP);
    const len = Atomics.load(this.hdr, active === 0 ? H_LEN0 : H_LEN1);
    const off = HEADER_BYTES + (active === 0 ? 0 : cap);
    const copy = len > 0 ? this.bytes.slice(off, off + len) : null;
    this.applyRaw(store, copy);
  }

  /** Lock-free seqlock read: retries on concurrent write and reclaims if a writer died mid-update. */
  sync(store: Record<string, string>): void {
    const seq = Atomics.load(this.hdr, H_SEQ);
    if ((seq & 1) === 0 && seq === this.version) return;
    let spins = 0;
    for (;;) {
      const s1 = Atomics.load(this.hdr, H_SEQ);
      if (s1 & 1) {
        if (++spins >= 64) {
          this.reclaimIfDead();
          spins = 0;
        }
        continue;
      }
      const active = Atomics.load(this.hdr, H_ACTIVE);
      const cap = Atomics.load(this.hdr, H_CAP);
      const len = Atomics.load(this.hdr, active === 0 ? H_LEN0 : H_LEN1);
      const off = HEADER_BYTES + (active === 0 ? 0 : cap);
      const copy = len > 0 ? this.bytes.slice(off, off + len) : null;
      const s2 = Atomics.load(this.hdr, H_SEQ);
      if (s1 !== s2) {
        if (++spins >= 64) {
          this.reclaimIfDead();
          spins = 0;
        }
        continue;
      }
      this.applyRaw(store, copy);
      this.version = s1;
      return;
    }
  }

  mutate(store: Record<string, string>, fn: (s: Record<string, string>) => void): void {
    this.lock();
    try {
      const current = Atomics.load(this.hdr, H_SEQ);
      if (current !== this.version) this.loadLocked(store);
      fn(store);
      try {
        this.writeStore(store);
      } catch (err) {
        this.loadLocked(store);
        throw err;
      }
      this.version = Atomics.load(this.hdr, H_SEQ);
    } finally {
      this.unlock();
    }
  }
}
