// SharedArrayBuffer-backed environment variable table for worker_threads.SHARE_ENV.
// Header (Int32Array): [0] spinlock (0/1), [1] version counter, [2] UTF-8 payload byte length.
// Payload (from byte 12): NUL-separated "KEY=VALUE" entries.

import { utf8Decode, utf8Encode } from './bindings/buffer.ts';

const H_LOCK = 0;
const H_VERSION = 1;
const H_LEN = 2;
const HEADER_BYTES = 12;
const INITIAL_BYTES = 64 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;

const objectKeys = Object.keys;
const defineProp = Object.defineProperty;

function setOwn(target: Record<string, string>, key: string, value: string): void {
  defineProp(target, key, { value, writable: true, enumerable: true, configurable: true });
}

export class SharedEnv {
  readonly sab: SharedArrayBuffer;
  private readonly hdr: Int32Array;
  private readonly bytes: Uint8Array;
  private version = -1;

  constructor(sab: SharedArrayBuffer, initial?: Record<string, string>) {
    this.sab = sab;
    this.hdr = new Int32Array(sab, 0, HEADER_BYTES / 4);
    this.bytes = new Uint8Array(sab);
    if (initial) {
      this.lock();
      try {
        this.writeStore(initial);
        const v = Atomics.load(this.hdr, H_VERSION) + 1;
        Atomics.store(this.hdr, H_VERSION, v);
        this.version = v;
      } finally {
        this.unlock();
      }
    }
  }

  static create(initial: Record<string, string>): SharedEnv {
    const Sab = SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer;
    return new SharedEnv(new Sab(INITIAL_BYTES, { maxByteLength: MAX_BYTES }), initial);
  }

  private lock(): void {
    while (Atomics.compareExchange(this.hdr, H_LOCK, 0, 1) !== 0) {
      // Brief spin: held only during an in-memory copy of environment variables.
    }
  }

  private unlock(): void {
    Atomics.store(this.hdr, H_LOCK, 0);
  }

  private writeStore(store: Record<string, string>): void {
    const keys = objectKeys(store);
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      parts.push(`${k}=${store[k]}`);
    }
    const encoded = utf8Encode(parts.join('\0'));
    const need = HEADER_BYTES + encoded.length;
    if (need > this.sab.byteLength) {
      const sab = this.sab as unknown as { growable?: boolean; grow(n: number): void };
      if (!sab.growable || need > MAX_BYTES) throw new RangeError('Shared process.env exceeded maximum size');
      let next = this.sab.byteLength * 2;
      while (next < need) next *= 2;
      sab.grow(Math.min(next, MAX_BYTES));
    }
    this.bytes.set(encoded, HEADER_BYTES);
    Atomics.store(this.hdr, H_LEN, encoded.length);
  }

  private loadInto(store: Record<string, string>): void {
    const len = Atomics.load(this.hdr, H_LEN);
    const raw = len > 0 ? utf8Decode(this.bytes.slice(HEADER_BYTES, HEADER_BYTES + len)) : '';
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

  sync(store: Record<string, string>): void {
    const v = Atomics.load(this.hdr, H_VERSION);
    if (v === this.version) return;
    this.lock();
    try {
      const latest = Atomics.load(this.hdr, H_VERSION);
      if (latest === this.version) return;
      this.loadInto(store);
      this.version = latest;
    } finally {
      this.unlock();
    }
  }

  mutate(store: Record<string, string>, fn: (s: Record<string, string>) => void): void {
    this.lock();
    try {
      const current = Atomics.load(this.hdr, H_VERSION);
      if (current !== this.version) this.loadInto(store);
      fn(store);
      this.writeStore(store);
      const next = current + 1;
      Atomics.store(this.hdr, H_VERSION, next);
      this.version = next;
    } finally {
      this.unlock();
    }
  }
}
