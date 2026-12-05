// MessagePort, MessageChannel and BroadcastChannel (node_messaging.cc), for
// threads that run in workers of their own (bindings/worker.ts).
//
// A channel is two rings in SharedArrayBuffers, one per direction. A message
// is written in V8's serialization format (serdes.ts) into the receiver's
// ring, so the receiver can take it synchronously (receiveMessageOnPort),
// even in a thread that waits in Atomics.wait for it: as in Node, once
// postMessage has returned in the sender. What shared memory cannot carry -
// SharedArrayBuffers, MessagePorts, WebAssembly modules, and what finds no
// room in the ring nor in the spill behind it (SPILL_MAX bytes since the
// receiver last took all of the spill) - goes through a MessagePort of the
// host, made for the channel when first needed (at the latest when one of
// its ports leaves the thread). Messages are numbered per direction: the
// receiver delivers both kinds in the order they were posted. Unlike Node,
// one through the host is there only after the receiving thread has run its
// event loop (not while it blocks), and the ones after it wait for it.
//
// A sender wakes the receiving thread through that thread's word in a wake
// table every thread of the program shares (loop.ts waits on it); each ring
// names the word of the thread that holds its port. The table also lists the
// threads, which a BroadcastChannel message goes to, through the kernel.

import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import {
  ValueDeserializer,
  ValueSerializer,
  isArrayBuffer,
  type DeserializeDelegate,
  type SerializeDelegate,
} from './serdes.ts';

// --- rings ------------------------------------------------------------------------------------

/** Header words of one direction of a channel. */
const H_OWNER = 0; // wake slot of the thread holding the receiving port; -1 while it travels
const H_CLOSED = 1; // 1 once the channel is closed
const H_SEQ = 2; // number of the next message posted
const H_EXPECT = 3; // number of the next message delivered (it travels with the port)
const H_READ = 4; // ring bytes read, modulo 2^32 (receiver)
const H_WRITE = 5; // ring bytes written, modulo 2^32 (sender)
const H_CAPACITY = 6; // ring size in bytes: a power of two
const H_SPILL_READ = 7; // spill bytes read, modulo 2^32 (receiver)
const H_SPILL_WRITE = 8; // spill bytes written, modulo 2^32 (sender)
const H_SPILL_BASE = 9; // the spill count at its buffer's start (sender, while the spill is empty)
const H_ID = 10; // unique non-zero id for this receiving ring, assigned lazily when FDs travel on it
const H_RX_CLOSED = 11; // 1 once the receiving port itself is closed
const HEADER = 64;
const RING_INITIAL = 16 * 1024;
/** Largest the ring grows to: it grows while it and the spill are empty (the spill's buffer follows it). */
const RING_MAX = 4 * 1024 * 1024;
/** Largest the spill grows to. */
const SPILL_MAX = 4 * 1024 * 1024;
/** Record length marking the rest of the ring as unused. */
const WRAP = 0xffffffff;

/**
 * One direction of a channel: a ring, and a spill after it, in one SharedArrayBuffer. Each is a queue of records
 * (length, number, the message's bytes) in the order they were posted; a message goes into the ring if it has
 * room, else into the spill, and the receiver takes the number it expects from whichever has it. The spill is
 * written in a row, from its start again once the receiver has taken all of it, so it grows without moving what
 * is in it: while the receiver blocks, the messages the ring has no room for wait there, up to SPILL_MAX bytes.
 */
class Ring {
  readonly sab: SharedArrayBuffer;
  readonly words: Int32Array;
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(sab: SharedArrayBuffer) {
    this.sab = sab;
    this.words = new Int32Array(sab, 0, HEADER / 4);
    // Length-tracking views: they see the buffer grow.
    this.bytes = new Uint8Array(sab);
    this.view = new DataView(sab);
  }

  /** A new direction; capacity 0: only its header (a BroadcastChannel's). */
  static create(owner: number, capacity = RING_INITIAL): Ring {
    const Sab = SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer;
    const ring = new Ring(new Sab(HEADER + capacity, { maxByteLength: HEADER + (capacity && RING_MAX + SPILL_MAX) }));
    ring.words[H_OWNER] = owner;
    ring.words[H_CAPACITY] = capacity;
    return ring;
  }

  get(word: number): number {
    return Atomics.load(this.words, word);
  }

  set(word: number, v: number): void {
    Atomics.store(this.words, word, v);
  }

  /** Appends a message; false when neither the ring nor the spill has room for it. */
  write(seq: number, data: Uint8Array): boolean {
    if (this.get(H_CAPACITY) === 0) return false;
    const need = 8 + ((data.length + 3) & ~3);
    return this.toRing(seq, data, need) || this.toSpill(seq, data, need);
  }

  private record(at: number, seq: number, data: Uint8Array): void {
    this.view.setUint32(at, data.length, true);
    this.view.setUint32(at + 4, seq, true);
    this.bytes.set(data, at + 8);
  }

  /** Grows the buffer to `size` bytes, if it is smaller; false when it cannot. */
  private grow(size: number): boolean {
    const sab = this.sab as unknown as { growable?: boolean; grow(n: number): void };
    if (size <= this.sab.byteLength) return true;
    if (!sab.growable) return false;
    sab.grow(size);
    return true;
  }

  private toRing(seq: number, data: Uint8Array, need: number): boolean {
    const w = this.get(H_WRITE) >>> 0;
    const used = (w - (this.get(H_READ) >>> 0)) >>> 0;
    let cap = this.get(H_CAPACITY);
    let pos = w & (cap - 1);
    let skip = cap - pos < need ? cap - pos : 0;
    if (used + skip + need > cap) {
      // It grows while nothing is in it or in the spill, whose buffer follows it.
      if (used !== 0 || this.get(H_SPILL_READ) !== this.get(H_SPILL_WRITE)) return false;
      while (cap < 2 * need) cap *= 2;
      if (cap > RING_MAX || !this.grow(HEADER + cap)) return false;
      this.set(H_CAPACITY, cap);
      pos = w & (cap - 1);
      skip = cap - pos < need ? cap - pos : 0;
    }
    if (skip) {
      this.view.setUint32(HEADER + pos, WRAP, true);
      pos = 0;
    }
    this.record(HEADER + pos, seq, data);
    this.set(H_WRITE, (w + skip + need) | 0);
    return true;
  }

  private toSpill(seq: number, data: Uint8Array, need: number): boolean {
    const w = this.get(H_SPILL_WRITE) >>> 0;
    // All taken: from the start again (the receiver reads the base only while a record is there).
    if (this.get(H_SPILL_READ) >>> 0 === w) this.set(H_SPILL_BASE, w);
    const start = HEADER + this.get(H_CAPACITY);
    const end = ((w - (this.get(H_SPILL_BASE) >>> 0)) >>> 0) + need;
    if (end > SPILL_MAX) return false;
    let size = Math.max(this.sab.byteLength - start, RING_INITIAL);
    while (size < end) size *= 2;
    if (!this.grow(start + Math.min(size, SPILL_MAX))) return false;
    this.record(start + end - need, seq, data);
    this.set(H_SPILL_WRITE, (w + need) | 0);
    return true;
  }

  /** Where the ring's next record starts (past a wrap), or -1. */
  private ringHead(): number {
    for (;;) {
      const r = this.get(H_READ) >>> 0;
      if (r === this.get(H_WRITE) >>> 0) return -1;
      const cap = this.get(H_CAPACITY);
      const pos = r & (cap - 1);
      if (this.view.getUint32(HEADER + pos, true) !== WRAP) return HEADER + pos;
      this.set(H_READ, (r + cap - pos) | 0);
    }
  }

  /** Where the spill's next record starts, or -1. The ring does not grow while there is one. */
  private spillHead(): number {
    const r = this.get(H_SPILL_READ) >>> 0;
    if (r === this.get(H_SPILL_WRITE) >>> 0) return -1;
    return HEADER + this.get(H_CAPACITY) + ((r - (this.get(H_SPILL_BASE) >>> 0)) >>> 0);
  }

  /** Where the record of message `seq` is, if it is the next of the ring or of the spill; or -1. */
  private find(seq: number): number {
    const at = this.ringHead();
    if (at >= 0 && this.view.getUint32(at + 4, true) === seq) return at;
    const spilled = this.spillHead();
    return spilled >= 0 && this.view.getUint32(spilled + 4, true) === seq ? spilled : -1;
  }

  /** Whether message `seq` is here. */
  has(seq: number): boolean {
    return this.find(seq) >= 0;
  }

  /** Takes message `seq`, or null when it is not here. */
  take(seq: number): Uint8Array | null {
    const at = this.find(seq);
    if (at < 0) return null;
    const length = this.view.getUint32(at, true);
    const data = this.bytes.slice(at + 8, at + 8 + length);
    const word = at < HEADER + this.get(H_CAPACITY) ? H_READ : H_SPILL_READ;
    this.set(word, ((this.get(word) >>> 0) + 8 + ((length + 3) & ~3)) | 0);
    return data;
  }
}

// --- the wake table ---------------------------------------------------------------------------

const SLOTS = 1024;
const BITMAP = SLOTS;
const THREAD_IDS = SLOTS + SLOTS / 32;
const TIDS = THREAD_IDS + 1;

/**
 * One word per thread of the program, which senders notify; a bitmap of the
 * words in use; the counter of thread ids; the kernel's tid of each slot's
 * thread. Slot 0 is the main thread's.
 */
export class WakeTable {
  readonly sab: SharedArrayBuffer;
  readonly words: Int32Array;

  /** A new table (the main thread's, `tid`), or the program's. */
  constructor(sab: SharedArrayBuffer | undefined, tid: number) {
    this.sab = sab ?? new SharedArrayBuffer((TIDS + SLOTS) * 4);
    this.words = new Int32Array(this.sab);
    if (!sab) {
      this.words[BITMAP] = 1;
      this.words[TIDS] = tid;
    }
  }

  /** The tids of the program's threads. */
  tids(): number[] {
    const out: number[] = [];
    for (let slot = 0; slot < SLOTS; slot++) {
      const tid = Atomics.load(this.words, TIDS + slot);
      if (tid) out.push(tid);
    }
    return out;
  }

  /** Whether kernel thread `tid` is still live in `words` (cleared as soon as the thread ends). */
  static hasTidIn(words: Int32Array, tid: number): boolean {
    if (tid <= 0) return false;
    for (let slot = 0; slot < SLOTS; slot++) {
      if (Atomics.load(words, TIDS + slot) === tid) return true;
    }
    return false;
  }

  hasTid(tid: number): boolean {
    return WakeTable.hasTidIn(this.words, tid);
  }

  setTid(slot: number, tid: number): void {
    Atomics.store(this.words, TIDS + slot, tid);
  }

  /** Marks a thread dead as soon as the kernel reports exit (before slot reuse). */
  markDead(slot: number): void {
    this.setTid(slot, 0);
  }

  /** A free slot, or -1. */
  alloc(): number {
    for (let i = 0; i < SLOTS / 32; i++) {
      for (;;) {
        const bits = Atomics.load(this.words, BITMAP + i);
        if (bits === -1) break;
        const free = ~bits & (bits + 1);
        if (Atomics.compareExchange(this.words, BITMAP + i, bits, bits | free) === bits) return i * 32 + 31 - Math.clz32(free);
      }
    }
    return -1;
  }

  free(slot: number): void {
    this.setTid(slot, 0);
    Atomics.and(this.words, BITMAP + (slot >> 5), ~(1 << (slot & 31)));
  }

  wake(slot: number): void {
    if (slot < 0) return;
    Atomics.store(this.words, slot, 1);
    Atomics.notify(this.words, slot);
  }

  isSlotAlive(slot: number): boolean {
    return slot >= 0 && slot < SLOTS && Atomics.load(this.words, TIDS + slot) > 0;
  }

  nextThreadId(): number {
    return Atomics.add(this.words, THREAD_IDS, 1) + 1;
  }
}

// --- in-flight transferred fd ledger ----------------------------------------------------------

const L_LOCK = 0; // owner kernel tid (0 = unlocked)
const L_COUNT = 1; // active high-water entry count
const L_CAP = 2; // entry capacity of current SAB byteLength
const L_NEXT_RING = 3; // monotonic non-zero ring id counter
const LEDGER_HEADER_WORDS = 4;
const LEDGER_ENTRY_WORDS = 4; // [fd, ringId, seq, owner]
const LEDGER_INITIAL_BYTES = 4096;
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const FD_EMPTY = -1;
const FD_CARRIER = -2; // sentinel linking an outer (ringId, seq, owner) to nested transferred ports

/**
 * Shared table of file descriptors currently in flight inside unread MessagePort
 * messages (TCP handles and FileHandles). Any thread in the process can reclaim
 * and close descriptors whose receiving port closed or whose owning worker died.
 */
class FdLedger {
  readonly sab: SharedArrayBuffer;
  private readonly words: Int32Array;
  private readonly isAlive: (tid: number) => boolean;
  private readonly tid: number;

  constructor(sab: SharedArrayBuffer | undefined, isAlive: (tid: number) => boolean, tid: number) {
    if (sab) {
      this.sab = sab;
      this.words = new Int32Array(sab);
    } else {
      const Sab = SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer;
      this.sab = new Sab(LEDGER_INITIAL_BYTES, { maxByteLength: LEDGER_MAX_BYTES });
      this.words = new Int32Array(this.sab);
      this.words[L_CAP] = ((LEDGER_INITIAL_BYTES >> 2) - LEDGER_HEADER_WORDS) / LEDGER_ENTRY_WORDS;
    }
    this.isAlive = isAlive;
    this.tid = tid > 0 ? tid : 1;
  }

  private lock(): void {
    let spins = 0;
    for (;;) {
      const prev = Atomics.compareExchange(this.words, L_LOCK, 0, this.tid);
      if (prev === 0) return;
      if (++spins >= 32) {
        if (!this.isAlive(prev)) {
          if (Atomics.compareExchange(this.words, L_LOCK, prev, this.tid) === prev) return;
        }
        spins = 0;
      }
    }
  }

  private unlock(): void {
    Atomics.compareExchange(this.words, L_LOCK, this.tid, 0);
  }

  ensureRingId(ring: Ring): number {
    const existing = ring.get(H_ID);
    if (existing > 0) return existing;
    const fresh = (Atomics.add(this.words, L_NEXT_RING, 1) + 1) | 0;
    const prev = Atomics.compareExchange(ring.words, H_ID, 0, fresh);
    return prev > 0 ? prev : fresh;
  }

  private insertLocked(fd: number, ringId: number, seq: number, owner: number): void {
    const w = this.words;
    let count = Atomics.load(w, L_COUNT);
    for (let i = 0; i < count; i++) {
      const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
      if (w[off] === FD_EMPTY) {
        w[off] = fd;
        w[off + 1] = ringId;
        w[off + 2] = seq | 0;
        w[off + 3] = owner;
        return;
      }
    }
    let cap = Atomics.load(w, L_CAP);
    if (count >= cap) {
      const maxBytes = LEDGER_MAX_BYTES;
      const nextBytes = Math.min(this.sab.byteLength * 2, maxBytes);
      const sab = this.sab as unknown as { growable?: boolean; grow(n: number): void };
      if (!sab.growable || nextBytes <= this.sab.byteLength) return;
      sab.grow(nextBytes);
      cap = ((nextBytes >> 2) - LEDGER_HEADER_WORDS) / LEDGER_ENTRY_WORDS;
      Atomics.store(w, L_CAP, cap);
    }
    const off = LEDGER_HEADER_WORDS + count * LEDGER_ENTRY_WORDS;
    w[off] = fd;
    w[off + 1] = ringId;
    w[off + 2] = seq | 0;
    w[off + 3] = owner;
    Atomics.store(w, L_COUNT, count + 1);
  }

  private shrinkLocked(): void {
    const w = this.words;
    let count = Atomics.load(w, L_COUNT);
    while (count > 0 && w[LEDGER_HEADER_WORDS + (count - 1) * LEDGER_ENTRY_WORDS] === FD_EMPTY) count--;
    Atomics.store(w, L_COUNT, count);
  }

  private reclaimDeadRingsLocked(deadRings: Set<number>): number[] {
    const w = this.words;
    const count = Atomics.load(w, L_COUNT);
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < count; i++) {
        const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
        if (w[off] === FD_EMPTY) continue;
        const owner = w[off + 3];
        if (owner < 0 && deadRings.has(-owner)) {
          const childRing = w[off + 1];
          if (!deadRings.has(childRing)) {
            deadRings.add(childRing);
            changed = true;
          }
        }
      }
    }
    const fds: number[] = [];
    for (let i = 0; i < count; i++) {
      const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
      const fd = w[off];
      if (fd === FD_EMPTY) continue;
      if (deadRings.has(w[off + 1]) || (w[off + 3] < 0 && deadRings.has(-w[off + 3]))) {
        if (fd >= 0) fds.push(fd);
        w[off] = FD_EMPTY;
      }
    }
    this.shrinkLocked();
    return fds;
  }

  /** Records `fds` sent on `ring` as message `seq`; returns `fds` if `ring` is already closed or owned by a dead thread. */
  add(fds: number[], ring: Ring, seq: number, isDeadOwner: (owner: number) => boolean): number[] {
    if (!fds.length) return [];
    const ringId = this.ensureRingId(ring);
    this.lock();
    try {
      const owner = ring.get(H_OWNER);
      if (ring.get(H_RX_CLOSED) !== 0 || isDeadOwner(owner)) return fds;
      for (let i = 0; i < fds.length; i++) this.insertLocked(fds[i], ringId, seq, owner);
      return [];
    } finally {
      this.unlock();
    }
  }

  /** Links a transferred port's carrier `(ring, seq)` so killing or closing the carrier reclaims nested FDs too. */
  addCarrier(ring: Ring, seq: number, isDeadOwner: (owner: number) => boolean): boolean {
    const ringId = this.ensureRingId(ring);
    this.lock();
    try {
      const owner = ring.get(H_OWNER);
      if (ring.get(H_RX_CLOSED) !== 0 || isDeadOwner(owner)) return false;
      this.insertLocked(FD_CARRIER, ringId, seq, owner);
      return true;
    } finally {
      this.unlock();
    }
  }

  /** Claims all FDs for message `(ringId, seq)` as the receiver takes it. */
  claimMessage(ringId: number, seq: number): number[] {
    if (ringId <= 0 || Atomics.load(this.words, L_COUNT) === 0) return [];
    this.lock();
    try {
      const w = this.words;
      const count = Atomics.load(w, L_COUNT);
      const wantSeq = seq | 0;
      const fds: number[] = [];
      for (let i = 0; i < count; i++) {
        const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
        const fd = w[off];
        if (fd === FD_EMPTY) continue;
        if (w[off + 1] === ringId && w[off + 2] === wantSeq) {
          if (fd >= 0) fds.push(fd);
          w[off] = FD_EMPTY;
        }
      }
      this.shrinkLocked();
      return fds;
    } finally {
      this.unlock();
    }
  }

  /** Updates `ring`'s owner word and any in-flight entries targeting `ring`; returns whether `ring` had entries. */
  reassignRing(ring: Ring, newOwner: number): boolean {
    const ringId = ring.get(H_ID);
    if (ringId <= 0 || Atomics.load(this.words, L_COUNT) === 0) {
      ring.set(H_OWNER, newOwner);
      return false;
    }
    this.lock();
    try {
      ring.set(H_OWNER, newOwner);
      const w = this.words;
      const count = Atomics.load(w, L_COUNT);
      let moved = false;
      for (let i = 0; i < count; i++) {
        const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
        if (w[off] !== FD_EMPTY && w[off + 1] === ringId) {
          w[off + 3] = newOwner;
          moved = true;
        }
      }
      return moved;
    } finally {
      this.unlock();
    }
  }

  /** Reclaims all unread FDs queued on `ringId` (and any nested transferred ports inside it). */
  reclaimRing(ringId: number): number[] {
    if (ringId <= 0 || Atomics.load(this.words, L_COUNT) === 0) return [];
    this.lock();
    try {
      return this.reclaimDeadRingsLocked(new Set([ringId]));
    } finally {
      this.unlock();
    }
  }

  /** Reclaims all unread FDs owned by a terminated/exited thread `slot`. */
  reclaimSlot(slot: number): number[] {
    if (slot < 0 || Atomics.load(this.words, L_COUNT) === 0) return [];
    this.lock();
    try {
      const w = this.words;
      const count = Atomics.load(w, L_COUNT);
      const deadRings = new Set<number>();
      for (let i = 0; i < count; i++) {
        const off = LEDGER_HEADER_WORDS + i * LEDGER_ENTRY_WORDS;
        if (w[off] !== FD_EMPTY && w[off + 3] === slot) deadRings.add(w[off + 1]);
      }
      if (deadRings.size === 0) return [];
      return this.reclaimDeadRingsLocked(deadRings);
    } finally {
      this.unlock();
    }
  }
}

// --- ports ------------------------------------------------------------------------------------

/** A message that went through the host, and what it carries. */
interface HostMessage {
  seq: number;
  data: Uint8Array;
  sabs: SharedArrayBuffer[];
  ports: PortDescriptor[];
  carried: object[];
}

/** A port on its way to another thread. */
export interface PortDescriptor {
  rx: SharedArrayBuffer;
  tx: SharedArrayBuffer;
  host: MessagePort;
  arrived: HostMessage[];
}

/** The host's MessagePorts in descriptors, all of which a host message transfers. */
function hostPorts(messages: HostMessage[], out: Transferable[] = []): Transferable[] {
  for (let i = 0; i < messages.length; i++) {
    const ports = messages[i].ports;
    for (let j = 0; j < ports.length; j++) {
      const d = ports[j];
      out.push(d.host);
      hostPorts(d.arrived, out);
    }
  }
  return out;
}

export function descriptorTransfer(d: PortDescriptor): Transferable[] {
  const out: Transferable[] = [d.host];
  return hostPorts(d.arrived, out);
}

class PortState {
  port: AnyObject = {};
  readonly rx: Ring;
  /** The peer's ring; null for a BroadcastChannel (only its header is used). */
  readonly tx: Ring | null;
  host: MessagePort | null = null;
  /** The other end, while both are in this thread and the channel has no host ports. */
  peer: PortState | null = null;
  /** For a BroadcastChannel: its name. */
  broadcast: string | null = null;
  /** Host messages that came, by number. */
  readonly arrived = new Map<number, HostMessage>();
  started = false;
  refed = false;
  moved = false;
  explicitUnref = false;
  /** close() was called; finish() runs in loop.closed so hasRef() stays true until close fires. */
  closing = false;
  /** Closed, or gone to another thread: it does nothing any more. */
  done = false;
  /** Gone to another thread (or to another object here). */
  detached = false;
  asyncId = -1;

  constructor(rx: Ring, tx: Ring | null) {
    this.rx = rx;
    this.tx = tx;
  }
}

// node_messaging.cc's messages.
const UNTRANSFERABLE = 'Found invalid value in transferList.';
const TRANSFER_UNSUPPORTED = 'Cannot transfer object of unsupported type.';
const CLONE_UNSUPPORTED = 'Cannot clone object of unsupported type.';
const TRANSFER_NEEDED = 'Object that needs transfer was found in message but not listed in transferList';

/** How host objects are written: a kind, then what it needs. */
const KIND_PORT = 0;
const KIND_TRANSFERABLE = 1;
const KIND_NATIVE = 2;
const KIND_TRANSFERRED = 3;
/** Envelope marker preceding deferred transfer payloads (ValueSerializer always starts with 0xff). */
const ENVELOPE_TAG = 0xfe;

/**
 * A binding's object that can be transferred (the fs binding's FileHandle):
 * its method returns how to make it again in another thread of the program,
 * new (internalBinding(binding)[ctor])(...args), plus optional `fds` and a
 * `commit` callback invoked only after serialization succeeds. One that can
 * be cloned (the blob binding's handle) has a NATIVE_CLONE method, which
 * returns the same and keeps it.
 */
export const NATIVE_TRANSFER = Symbol('native transfer');
export const NATIVE_CLONE = Symbol('native clone');
/** Cloneable native objects whose prototypes/own keys must stay invisible to JS reflection (KeyObject, CryptoKey, X509Certificate). */
export const nativeCloners = new WeakMap<object, () => NativeTransfer>();
export interface NativeTransfer {
  binding: string;
  ctor: string;
  args: unknown[];
  fds?: number[];
  commit?: () => void;
}

/** kTransferable and kCloneable (util binding's constants). */
const TRANSFERABLE = 1;
const CLONEABLE = 2;

function codeError(Ctor: new (m: string) => Error, code: string, message: string): Error {
  return Object.assign(new Ctor(message), { code });
}

/** What is being transferred along with a message. */
interface Transfer {
  ports: PortState[];
  buffers: ArrayBuffer[];
  transferables: Set<object>;
}

/** Packs serialized transfer entries ahead of the main payload under ENVELOPE_TAG. */
function packEnvelope(entries: Uint8Array[], main: Uint8Array): Uint8Array {
  let total = 5 + main.length;
  for (let i = 0; i < entries.length; i++) total += 4 + entries[i].length;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  buf[0] = ENVELOPE_TAG;
  view.setUint32(1, entries.length, true);
  let at = 5;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    view.setUint32(at, e.length, true);
    buf.set(e, at + 4);
    at += 4 + e.length;
  }
  buf.set(main, at);
  return buf;
}

/** Unpacks ENVELOPE_TAG bytes into deferred transfer entries + main payload. */
function unpackEnvelope(data: Uint8Array): { entries: Uint8Array[]; main: Uint8Array } | null {
  if (data.length < 5 || data[0] !== ENVELOPE_TAG) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint32(1, true);
  let at = 5;
  const entries: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const len = view.getUint32(at, true);
    at += 4;
    entries.push(data.subarray(at, at + len));
    at += len;
  }
  return { entries, main: data.subarray(at) };
}

/** The message threads of one runtime; the loop asks it for messages to deliver (loop.ts). */
export class Messaging {
  private readonly rt: Runtime;
  private readonly perContext: () => AnyObject;
  readonly table: WakeTable;
  readonly ledger: FdLedger;
  readonly slot: number;
  private readonly states = new WeakMap<object, PortState>();
  private readonly live = new Set<PortState>();
  private readonly portFinalizer: FinalizationRegistry<Ring>;
  private createObject: ((info: string) => AnyObject) | null = null;
  readonly MessagePort: new (token?: unknown) => AnyObject;
  private readonly MovedMessagePort: new (token?: unknown) => AnyObject;

  constructor(rt: Runtime, perContext: () => AnyObject, table: WakeTable, slot: number, fdLedgerSab?: SharedArrayBuffer) {
    this.rt = rt;
    this.perContext = perContext;
    this.table = table;
    this.slot = slot;
    this.ledger = new FdLedger(
      fdLedgerSab,
      (tid) => table.hasTid(tid) && rt.sys.n(K.tkill, tid, 0) === 0,
      rt.ctx.tid,
    );
    this.portFinalizer = new FinalizationRegistry<Ring>((rx) => {
      Atomics.store(rx.words, H_RX_CLOSED, 1);
      this.closeFds(this.ledger.reclaimRing(rx.get(H_ID)));
    });
    rt.loop.messages = this;
    rt.loop.wakeWord = { words: table.words, slot };
    rt.ctx.onmessage = (_from, data) => {
      if ((data as Broadcast).type === 'broadcast') this.broadcastArrived(data as Broadcast);
    };
    const ms = this;
    const token = Symbol('construct');
    const state = (self: object): PortState => {
      const st = ms.states.get(self);
      if (!st) throw codeError(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type MessagePort');
      return st;
    };
    const protoMethods = {
      postMessage(this: object, ...args: unknown[]): boolean {
        if (args.length === 0) throw codeError(TypeError, 'ERR_MISSING_ARGS', 'Not enough arguments to MessagePort.postMessage');
        ms.post(state(this), args[0], args[1]);
        return true;
      },
      start(this: object): void {
        const st = state(this);
        if (!st.done && !st.closing) {
          st.started = true;
          if (st.moved && !st.refed && !st.explicitUnref) {
            st.refed = true;
            rt.loop.ref();
          }
        }
      },
      close(this: object): void {
        ms.close(state(this), true);
      },
      ref(this: object): void {
        const st = state(this);
        st.explicitUnref = false;
        if (!st.refed && !st.done) rt.loop.ref();
        st.refed = true;
      },
      unref(this: object): void {
        const st = state(this);
        st.explicitUnref = true;
        if (st.refed && !st.done) rt.loop.unref();
        st.refed = false;
      },
      /** undefined once closed, as for a closed handle. */
      hasRef(this: object): boolean | undefined {
        const st = state(this);
        return st.done ? undefined : st.refed;
      },
    };
    // A plain function, not a class: calling it without new must fail as Node's does, and lib/
    // gives it a prototype chain of its own (internal/worker/io).
    const MessagePort = function MessagePort(this: AnyObject, t?: unknown) {
      if (t !== token || !new.target) throw codeError(TypeError, 'ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
    } as unknown as new (token?: unknown) => AnyObject;
    Object.assign(MessagePort.prototype, protoMethods);
    for (const name of Object.keys(MessagePort.prototype)) {
      Object.defineProperty(MessagePort.prototype, name, { enumerable: false });
    }
    this.MessagePort = MessagePort;
    // The names programs see: the build minifies function names.
    Object.defineProperty(MessagePort, 'name', { value: 'MessagePort' });

    // Standalone constructor for moveMessagePortToContext: separate prototype without EventTarget getters.
    const MovedMessagePort = function MessagePort(this: AnyObject, t?: unknown) {
      if (t !== token || !new.target) throw codeError(TypeError, 'ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
    } as unknown as new (token?: unknown) => AnyObject;
    Object.assign(MovedMessagePort.prototype, protoMethods);
    for (const name of Object.keys(MovedMessagePort.prototype)) {
      Object.defineProperty(MovedMessagePort.prototype, name, { enumerable: false });
    }
    Object.defineProperty(MovedMessagePort, 'name', { value: 'MessagePort' });
    this.MovedMessagePort = MovedMessagePort;

    this.newPort = (st) => {
      const port = new this.MessagePort(token);
      st.port = port;
      this.states.set(port, st);
      this.live.add(st);
      if (st.tx) this.portFinalizer.register(port, st.rx, st);
      st.asyncId = (rt.binding('async_wrap') as { emitInit(t: string, r: object): number }).emitInit('MESSAGEPORT', port);
      port[rt.symbols.oninit]?.();
      return port;
    };
    this.newMovedPort = (st) => {
      st.moved = true;
      const port = new this.MovedMessagePort(token);
      st.port = port;
      this.states.set(port, st);
      this.live.add(st);
      if (st.tx) this.portFinalizer.register(port, st.rx, st);
      return port;
    };
  }

  /** Makes the JavaScript object of a port (oninit sets it up as lib/ wants it). */
  private readonly newPort: (st: PortState) => AnyObject;
  private readonly newMovedPort: (st: PortState) => AnyObject;

  private closeFds(fds: readonly number[]): void {
    for (let i = 0; i < fds.length; i++) {
      if (fds[i] >= 0) this.rt.sys.call(K.close, fds[i]);
    }
  }

  private closeArrivedHosts(st: PortState): void {
    const closeMsg = (m: HostMessage): void => {
      for (let i = 0; i < m.ports.length; i++) {
        m.ports[i].host.close();
        for (let j = 0; j < m.ports[i].arrived.length; j++) closeMsg(m.ports[i].arrived[j]);
      }
    };
    st.arrived.forEach(closeMsg);
    st.arrived.clear();
  }

  state(port: unknown): PortState {
    const st = typeof port === 'object' && port !== null ? this.states.get(port) : undefined;
    if (!st) throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
    return st;
  }

  private cloneError(message: string): Error {
    return new (this.perContext().DOMException as new (m: string, n: string) => Error)(message, 'DataCloneError');
  }

  /** A new channel's two ends, both in this thread. */
  channel(): [AnyObject, AnyObject] {
    const a = Ring.create(this.slot);
    const b = Ring.create(this.slot);
    const one = new PortState(a, b);
    const two = new PortState(b, a);
    one.peer = two;
    two.peer = one;
    return [this.newPort(one), this.newPort(two)];
  }

  // --- sending ---

  /** A transfer list as postMessage() takes it: an iterable, or options with one in `transfer` (WebIDL). */
  private transferList(arg: unknown): unknown[] {
    if (arg === undefined || arg === null) return [];
    if (typeof arg !== 'object' && typeof arg !== 'function') {
      throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Optional transferList argument must be an iterable');
    }
    if (Symbol.iterator in arg) return [...(arg as Iterable<unknown>)];
    const t = (arg as { transfer?: unknown }).transfer;
    if (t === undefined) return [];
    try {
      if (typeof t !== 'object' || t === null) throw new TypeError();
      return [...(t as Iterable<unknown>)];
    } catch {
      throw codeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Optional options.transfer argument must be an iterable');
    }
  }

  /** Sorts a transfer list out, with what transferables bring along (a stream's port). */
  private classify(list: unknown[], source: PortState | null): Transfer {
    const { symbols } = this.rt;
    const out: Transfer = { ports: [], buffers: [], transferables: new Set() };
    const add = (entry: unknown, nested: boolean): void => {
      if ((typeof entry !== 'object' && typeof entry !== 'function') || entry === null) throw this.cloneError(UNTRANSFERABLE);
      if (this.rt.isUntransferable(entry)) {
        throw this.cloneError(TRANSFER_UNSUPPORTED);
      }
      if (isArrayBuffer(entry)) {
        if ((entry as { detached?: boolean }).detached) throw this.cloneError(TRANSFER_UNSUPPORTED);
        if (out.buffers.includes(entry as ArrayBuffer)) throw this.cloneError('Transfer list contains duplicate ArrayBuffer');
        out.buffers.push(entry as ArrayBuffer);
        return;
      }
      const st = this.states.get(entry);
      if (st) {
        if (st === source) throw this.cloneError('Transfer list contains source port');
        if (!nested && (st.done || st.closing)) throw this.cloneError('MessagePort in transfer list is already detached');
        if (out.ports.includes(st)) throw this.cloneError('Transfer list contains duplicate MessagePort');
        out.ports.push(st);
        return;
      }
      const native = typeof (entry as AnyObject)[NATIVE_TRANSFER] === 'function';
      if (!native && ((this.rt.getTransferMode(entry) as number) & TRANSFERABLE) === 0) {
        throw this.cloneError(UNTRANSFERABLE);
      }
      if (out.transferables.has(entry)) throw this.cloneError(`Transfer list contains duplicate ${(entry as AnyObject).constructor?.name}`);
      out.transferables.add(entry);
    };
    list.forEach((e) => add(e, false));
    // Live Set iteration visits nested transferables added by add() (e.g. TransformStream -> streams -> MessagePorts).
    out.transferables.forEach((t) => {
      const nested = (t as AnyObject)[symbols.messaging_transfer_list_symbol];
      if (typeof nested === 'function') {
        const items = nested.call(t);
        if (Array.isArray(items)) {
          for (let i = 0; i < items.length; i++) add(items[i], true);
        } else {
          for (const n of items) add(n, true);
        }
      }
    });
    return out;
  }

  /**
   * Two-phase serialization matching Node's Message::Serialize: first serialize `value`
   * without calling [kTransfer]() / [NATIVE_TRANSFER](), so a DataCloneError leaves all
   * transferred handles untouched; only then finalize deferred transfers.
   */
  private serialize(value: unknown, transfer: Transfer, transferBuffers: boolean): { data: Uint8Array; out: Outgoing } {
    const out = new Outgoing(this.rt, this.states, transfer, (m) => this.cloneError(m));
    const ser = new ValueSerializer(out);
    if (transferBuffers) transfer.buffers.forEach((ab, i) => ser.transferArrayBuffer(i, ab));
    ser.writeHeader();
    ser.writeValue(value);
    const main = ser.release();
    const checkPorts = (): void => {
      for (let i = 0; i < transfer.ports.length; i++) {
        const p = transfer.ports[i];
        if (p.done || p.closing) throw this.cloneError('MessagePort in transfer list is already detached');
      }
    };
    if (out.deferred.length === 0) {
      checkPorts();
      return { data: main, out };
    }
    const entries: Uint8Array[] = [];
    try {
      for (let i = 0; i < out.deferred.length; i++) {
        const entrySer = new ValueSerializer(out);
        if (transferBuffers) transfer.buffers.forEach((ab, j) => entrySer.transferArrayBuffer(j, ab));
        entrySer.writeHeader();
        out.writeDeferredTransfer(entrySer, out.deferred[i]);
        entries.push(entrySer.release());
      }
      checkPorts();
    } catch (err) {
      out.commitAll();
      this.closeFds(out.fds);
      throw err;
    }
    return { data: packEnvelope(entries, main), out };
  }

  private post(st: PortState, value: unknown, transferArg: unknown): void {
    const transfer = this.classify(this.transferList(transferArg), st);
    if (st.tx && transfer.ports.some((p) => p.rx.sab === st.tx!.sab)) {
      // The port this one sends to, sent through itself: nothing would ever read it (as Node).
      this.rt.process.emitWarning('The target port was posted to itself, and the communication channel was lost');
      for (let i = 0; i < transfer.buffers.length; i++) detach(this.rt, transfer.buffers[i]);
      for (let i = 0; i < transfer.ports.length; i++) {
        const p = transfer.ports[i];
        Atomics.store(p.rx.words, H_RX_CLOSED, 1);
        this.closeFds(this.ledger.reclaimRing(p.rx.get(H_ID)));
        this.closeArrivedHosts(p);
        this.portFinalizer.unregister(p);
        p.detached = true;
        this.finish(p);
      }
      this.close(st, true);
      return;
    }
    const { data, out } = this.serialize(value, transfer, false);
    out.commitAll();
    const closed =
      st.done ||
      st.closing ||
      (st.tx !== null && (Atomics.load(st.tx.words, H_CLOSED) !== 0 || Atomics.load(st.tx.words, H_RX_CLOSED) !== 0));
    if (closed) {
      this.closeFds(out.fds);
      for (let i = 0; i < out.ports.length; i++) {
        const p = out.ports[i];
        Atomics.store(p.rx.words, H_RX_CLOSED, 1);
        this.closeFds(this.ledger.reclaimRing(p.rx.get(H_ID)));
        this.closeArrivedHosts(p);
        this.portFinalizer.unregister(p);
        p.detached = true;
        this.finish(p);
      }
      for (let i = 0; i < transfer.buffers.length; i++) detach(this.rt, transfer.buffers[i]);
      return;
    }
    if (st.broadcast !== null) {
      const msg: Broadcast = { type: 'broadcast', name: st.broadcast, data, sabs: out.sabs };
      this.broadcastArrived(msg, st);
      const tids = this.table.tids();
      for (let i = 0; i < tids.length; i++) if (tids[i] !== this.rt.ctx.tid) this.rt.ctx.post(tids[i], msg, []);
    } else {
      const tx = st.tx!;
      const seq = Atomics.add(tx.words, H_SEQ, 1) >>> 0;
      const isDeadOwner = (owner: number): boolean => owner >= 0 && !this.table.isSlotAlive(owner);
      if (out.fds.length > 0) {
        const rejected = this.ledger.add(out.fds, tx, seq, isDeadOwner);
        if (rejected.length > 0) {
          this.closeFds(rejected);
          for (let i = 0; i < transfer.buffers.length; i++) detach(this.rt, transfer.buffers[i]);
          return;
        }
      }
      if (out.ports.length + out.sabs.length + out.carried.length === 0 && tx.write(seq, data)) {
        this.table.wake(Atomics.load(tx.words, H_OWNER));
      } else {
        const ports: PortDescriptor[] = [];
        if (out.ports.length > 0) {
          const carrierId = this.ledger.ensureRingId(tx);
          if (!this.ledger.addCarrier(tx, seq, isDeadOwner)) {
            for (let i = 0; i < out.ports.length; i++) {
              const p = out.ports[i];
              Atomics.store(p.rx.words, H_RX_CLOSED, 1);
              this.closeFds(this.ledger.reclaimRing(p.rx.get(H_ID)));
              this.closeArrivedHosts(p);
              this.portFinalizer.unregister(p);
              p.detached = true;
              this.finish(p);
            }
            this.closeFds(this.ledger.claimMessage(carrierId, seq));
            for (let i = 0; i < transfer.buffers.length; i++) detach(this.rt, transfer.buffers[i]);
            return;
          }
          for (let i = 0; i < out.ports.length; i++) {
            const p = out.ports[i];
            this.ledger.reassignRing(p.rx, -carrierId);
            ports.push(this.describe(p, -carrierId, true));
          }
        }
        const msg: HostMessage = { seq, data, sabs: out.sabs, ports, carried: out.carried };
        if (st.peer) {
          // Both ends are here: no host needed, and the message can be taken at once (receiveMessageOnPort), as in
          // Node. Should the receiving end leave, it takes the message along (describe()).
          st.peer.arrived.set(seq, { ...msg, sabs: this.sharedAgain(out.sabs) });
          this.rt.loop.wake();
        } else {
          const transferables: Transferable[] = [data.buffer];
          hostPorts([msg], transferables);
          this.ensureHost(st).postMessage(msg, transferables);
        }
      }
    }
    // The buffers transferred went as copies; the originals are detached, as transfers leave them.
    for (let i = 0; i < transfer.buffers.length; i++) detach(this.rt, transfer.buffers[i]);
  }

  /** The channel's host ports, made when first needed: both ends are in this thread until one leaves. */
  private ensureHost(st: PortState): MessagePort {
    if (!st.host) {
      const peer = st.peer!;
      const { port1, port2 } = new this.rt.host.MessageChannel();
      this.listen(st, port1);
      this.listen(peer, port2);
      st.peer = peer.peer = null;
    }
    return st.host!;
  }

  private listen(st: PortState, host: MessagePort): void {
    st.host = host;
    listenHost(host, (m: HostMessage) => {
      st.arrived.set(m.seq, m);
      this.rt.loop.wake();
    });
  }

  /** A port leaving this thread: it is detached here, and its state goes in the message. */
  private describe(st: PortState, newOwner = -1, ownerUpdated = false): PortDescriptor {
    const host = this.ensureHost(st);
    listenHost(host, null);
    if (!ownerUpdated) this.ledger.reassignRing(st.rx, newOwner);
    const arrived: HostMessage[] = [];
    st.arrived.forEach((m) => arrived.push(m));
    st.arrived.clear();
    const d: PortDescriptor = { rx: st.rx.sab, tx: st.tx!.sab, host, arrived };
    this.portFinalizer.unregister(st);
    st.host = null;
    st.detached = true;
    this.finish(st);
    return d;
  }

  /** Sends a port to another thread through the kernel (a Worker's own port): its descriptor and what to transfer. */
  transfer(port: AnyObject, targetSlot = -1): PortDescriptor {
    return this.describe(this.state(port), targetSlot);
  }

  /** A port that came from another thread. */
  adopt(d: PortDescriptor, moved = false): AnyObject {
    const st = new PortState(new Ring(d.rx), new Ring(d.tx));
    for (let i = 0; i < d.arrived.length; i++) st.arrived.set(d.arrived[i].seq, d.arrived[i]);
    this.listen(st, d.host);
    this.ledger.reassignRing(st.rx, this.slot);
    return moved ? this.newMovedPort(st) : this.newPort(st);
  }

  // --- receiving ---

  private available(st: PortState): boolean {
    const expect = Atomics.load(st.rx.words, H_EXPECT) >>> 0;
    return st.arrived.has(expect) || st.rx.has(expect);
  }

  /** Posted but not delivered yet: in the ring, on its way through the host, or being written. */
  private outstanding(st: PortState): boolean {
    return Atomics.load(st.rx.words, H_EXPECT) !== Atomics.load(st.rx.words, H_SEQ);
  }

  /** The other end closed the channel: this end closes only after all queued messages are read. */
  private closing(st: PortState): boolean {
    return st.tx !== null && Atomics.load(st.rx.words, H_CLOSED) !== 0 && !this.outstanding(st);
  }

  private deserializePayload(data: Uint8Array, incoming: Incoming, buffers?: ArrayBuffer[]): unknown {
    const env = unpackEnvelope(data);
    if (env) {
      incoming.setEnvelope(env.entries, buffers);
      const des = new ValueDeserializer(env.main, incoming);
      if (buffers) buffers.forEach((ab, i) => des.transferArrayBuffer(i, ab));
      des.readHeader();
      return des.readValue();
    }
    const des = new ValueDeserializer(data, incoming);
    if (buffers) buffers.forEach((ab, i) => des.transferArrayBuffer(i, ab));
    des.readHeader();
    return des.readValue();
  }

  /** Takes the next message: its value (or the error deserializing it threw) and the ports it brought. */
  private next(st: PortState): { value: unknown; ports: AnyObject[]; error?: unknown } | null {
    const expect = Atomics.load(st.rx.words, H_EXPECT) >>> 0;
    const msg = st.arrived.get(expect);
    if (msg) st.arrived.delete(expect);
    const data = msg ? msg.data : st.rx.take(expect);
    if (!data) return null;
    Atomics.store(st.rx.words, H_EXPECT, (expect + 1) | 0);
    const ports = msg ? msg.ports.map((d) => this.adopt(d, st.moved)) : [];
    const claimedFds = this.ledger.claimMessage(st.rx.get(H_ID), expect);
    const incoming = new Incoming(this.rt, ports, msg?.sabs ?? [], msg?.carried ?? [], () => this.createObject, st.moved);
    try {
      const value = this.deserializePayload(data, incoming);
      if (incoming.contextUnavailable) {
        this.closeFds(claimedFds.length ? claimedFds : incoming.discardedFds);
        for (let i = 0; i < ports.length; i++) {
          const ps = this.states.get(ports[i]);
          if (ps) this.close(ps, true);
        }
        return {
          value: undefined,
          ports: [],
          error: codeError(
            Error,
            'ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE',
            'A message object could not be deserialized successfully in the target vm.Context',
          ),
        };
      }
      return { value, ports };
    } catch (error) {
      this.closeFds(claimedFds.length ? claimedFds : incoming.discardedFds);
      return { value: undefined, ports, error };
    }
  }

  private emitNext(st: PortState): void {
    const m = this.next(st);
    if (!m) return;
    if (st.moved) {
      this.rt.call(() => {
        if ('error' in m) st.port.onmessageerror?.({ type: 'messageerror', data: m.error, target: st.port });
        else st.port.onmessage?.({ type: 'message', data: m.value, ports: m.ports, target: st.port });
      });
      return;
    }
    const emit = this.perContext().emitMessage as (this: object, data: unknown, ports: unknown[], type: string) => void;
    this.rt.call(() => {
      if ('error' in m) emit.call(st.port, m.error, [], 'messageerror');
      else emit.call(st.port, m.value, m.ports, 'message');
    });
  }

  /** Whether the loop has something to deliver. */
  pending(): boolean {
    let found = false;
    this.live.forEach((st) => {
      if (!found && !st.closing && ((st.started && this.available(st)) || this.closing(st))) found = true;
    });
    return found;
  }

  /** Delivers what has come (in the loop's poll phase): at most 1000 messages a port, as Node. */
  deliver(): void {
    const snapshot: PortState[] = [];
    this.live.forEach((st) => snapshot.push(st));
    for (let i = 0; i < snapshot.length; i++) {
      const st = snapshot[i];
      // What a port has when it closes still comes, as in Node; a port sent away gets no more.
      for (let n = 0; n < 1000 && st.started && !st.detached && this.available(st); n++) this.emitNext(st);
      if (!st.done && !st.closing && this.closing(st)) this.close(st, false);
    }
  }

  /** No message is on its way through the host to a port here (bindings/worker.ts waits for that). */
  settled(): boolean {
    let ok = true;
    this.live.forEach((st) => {
      if (ok && this.outstanding(st) && !this.available(st)) ok = false;
    });
    return ok;
  }

  receive(port: unknown): unknown {
    const st = this.state(port);
    const m = st.done || st.closing ? null : this.next(st);
    if (!m) return this.rt.symbols.no_message_symbol;
    if ('error' in m) throw m.error;
    return m.value;
  }

  drain(port: unknown): void {
    const st = this.state(port);
    while (!st.done && !st.closing && this.available(st)) this.emitNext(st);
  }

  stop(port: unknown): void {
    this.state(port).started = false;
  }

  // --- closing ---

  /** Ends a port here: it does nothing any more (closed, or gone to another thread). */
  private finish(st: PortState): void {
    if (st.done) return;
    st.done = true;
    this.live.delete(st);
    if (st.refed) this.rt.loop.unref();
    if (st.asyncId > 0) {
      const aw = this.rt.binding('async_wrap');
      if (aw.async_hook_fields[aw.constants.kDestroy] > 0) aw.queueDestroyAsyncId(st.asyncId);
    }
  }

  private close(st: PortState, initiator: boolean): void {
    if (st.done || st.closing) return;
    st.closing = true;
    this.portFinalizer.unregister(st);
    Atomics.store(st.rx.words, H_RX_CLOSED, 1);
    this.closeFds(this.ledger.reclaimRing(st.rx.get(H_ID)));
    this.closeArrivedHosts(st);
    if (initiator && st.tx) {
      Atomics.store(st.rx.words, H_CLOSED, 1);
      Atomics.store(st.tx.words, H_CLOSED, 1);
      this.table.wake(Atomics.load(st.tx.words, H_OWNER));
    }
    this.live.delete(st);
    st.host?.close();
    const loop = this.rt.loop;
    loop.ref();
    loop.closed(() => {
      this.finish(st);
      loop.unref();
      this.rt.call(() => st.port[this.rt.symbols.handle_onclose]?.());
    });
  }

  /** Closes the channels whose other end was in the thread of `slot`, which has ended. */
  orphan(slot: number): void {
    this.live.forEach((st) => {
      if (st.tx && Atomics.load(st.tx.words, H_OWNER) === slot) Atomics.store(st.rx.words, H_CLOSED, 1);
    });
  }

  /** Reclaims and closes all unread transferred FDs belonging to ended/terminated thread `slot`. */
  reclaimSlot(slot: number): void {
    this.closeFds(this.ledger.reclaimSlot(slot));
  }

  /** This thread ends: the other ends of its channels see them close and unread FDs here are closed. */
  shutdown(): void {
    this.live.forEach((st) => {
      Atomics.store(st.rx.words, H_RX_CLOSED, 1);
      this.closeFds(this.ledger.reclaimRing(st.rx.get(H_ID)));
      this.closeArrivedHosts(st);
      if (!st.tx) return;
      Atomics.store(st.tx.words, H_CLOSED, 1);
      this.table.wake(Atomics.load(st.tx.words, H_OWNER));
    });
    this.reclaimSlot(this.slot);
  }

  // --- BroadcastChannel and structuredClone ---

  /** A BroadcastChannel's handle; its messages go to every thread (relayed by the kernel). */
  private broadcastChannel(name: string): AnyObject {
    const st = new PortState(Ring.create(this.slot, 0), null);
    st.broadcast = name;
    return this.newPort(st);
  }

  /** A BroadcastChannel message, for the channels of its name here but `from`. */
  broadcastArrived(msg: Broadcast, from: PortState | null = null): void {
    this.live.forEach((st) => {
      if (st === from || st.broadcast !== msg.name) return;
      const seq = Atomics.add(st.rx.words, H_SEQ, 1) >>> 0;
      st.arrived.set(seq, { seq, data: msg.data, sabs: this.sharedAgain(msg.sabs), ports: [], carried: [] });
    });
    this.rt.loop.wake();
  }

  /** The same shared memory in new SharedArrayBuffer objects, as a clone gives it in Node. */
  private sharedAgain(sabs: SharedArrayBuffer[]): SharedArrayBuffer[] {
    return sabs.map((sab) => this.rt.host.structuredClone(sab));
  }

  /** structuredClone(): through the serializer, transfers included, within this thread. */
  private clone(value: unknown, options?: { transfer?: unknown }): unknown {
    const transfer = this.classify(this.transferList(options?.transfer ?? null), null);
    const { data, out } = this.serialize(value, transfer, true);
    out.commitAll();
    const ports = out.ports.map((st) => this.move(st));
    const buffers = transfer.buffers.map((ab) => detach(this.rt, ab));
    const incoming = new Incoming(this.rt, ports, this.sharedAgain(out.sabs), out.carried, () => this.createObject, false);
    try {
      return this.deserializePayload(data, incoming, buffers);
    } catch (err) {
      this.closeFds(out.fds);
      throw err;
    }
  }

  /** A port transferred within this thread: a new object takes its state over. */
  private move(st: PortState, toContext = false): AnyObject {
    const moved = new PortState(st.rx, st.tx);
    st.arrived.forEach((m, seq) => moved.arrived.set(seq, m));
    st.arrived.clear();
    if (st.host) this.listen(moved, st.host);
    moved.peer = st.peer;
    if (moved.peer) moved.peer.peer = moved;
    this.portFinalizer.unregister(st);
    st.peer = null;
    st.host = null;
    st.detached = true;
    this.finish(st);
    return toContext ? this.newMovedPort(moved) : this.newPort(moved);
  }

  binding(): Binding {
    const ms = this;
    const perContext = this.perContext();
    return {
      DOMException: perContext.DOMException,
      QuotaExceededError: perContext.QuotaExceededError,
      exposeLazyDOMExceptionProperty(target: AnyObject) {
        Object.defineProperty(target, 'DOMException', {
          configurable: true,
          writable: true,
          enumerable: false,
          value: perContext.DOMException,
        });
      },
      MessagePort: this.MessagePort,
      MessageChannel: Object.defineProperty(
        function MessageChannel(this: AnyObject) {
          if (!new.target) throw codeError(TypeError, 'ERR_CONSTRUCT_CALL_REQUIRED', "Class constructor MessageChannel cannot be invoked without 'new'");
          [this.port1, this.port2] = ms.channel();
        },
        'name',
        { value: 'MessageChannel' },
      ),
      broadcastChannel: (name: unknown) => ms.broadcastChannel(String(name)),
      drainMessagePort: (port: unknown) => ms.drain(port),
      stopMessagePort: (port: unknown) => ms.stop(port),
      receiveMessageOnPort: (port: unknown) => ms.receive(port),
      moveMessagePortToContext: (port: unknown) => {
        const st = ms.state(port);
        if (st.done || st.closing) throw codeError(Error, 'ERR_CLOSED_MESSAGE_PORT', 'Cannot send data on closed MessagePort');
        return ms.move(st, true);
      },
      setDeserializerCreateObjectFunction(fn: (info: string) => AnyObject) {
        ms.createObject = fn;
      },
      structuredClone: (value: unknown, options?: { transfer?: unknown }) => ms.clone(value, options),
    };
  }
}

/** What a thread posts to the others for a BroadcastChannel. */
export interface Broadcast {
  type: 'broadcast';
  name: string;
  data: Uint8Array;
  sabs: SharedArrayBuffer[];
}

/**
 * Receives a host port's messages (`fn` null: stops). Under Node.js, as a
 * Node-style listener: an event listener would make the host build an event
 * with its undici, which loaded now would take this runtime's Event.
 */
function listenHost(port: MessagePort, fn: ((data: any) => void) | null): void {
  const node = port as unknown as { on?(t: string, f: (d: unknown) => void): void; removeAllListeners(t: string): void };
  if (typeof node.on === 'function') {
    node.removeAllListeners('message');
    if (fn) node.on('message', fn);
  } else {
    port.onmessage = fn && ((e: MessageEvent) => fn(e.data));
  }
}

/** Detaches a transferred ArrayBuffer; returns one with its contents. */
function detach(rt: Runtime, ab: ArrayBuffer): ArrayBuffer {
  const transfer = (ab as unknown as { transfer?: () => ArrayBuffer }).transfer;
  return transfer ? transfer.call(ab) : rt.host.structuredClone(ab, { transfer: [ab] });
}

/** Writes host objects: ports transferred, and lib/'s transferable and cloneable objects. */
class Outgoing implements SerializeDelegate {
  readonly sabs: SharedArrayBuffer[] = [];
  readonly carried: object[] = [];
  readonly ports: PortState[];
  readonly deferred: object[] = [];
  readonly fds: number[] = [];
  private readonly commits: (() => void)[] = [];
  private readonly deferredIndex = new Map<object, number>();
  private readonly rt: Runtime;
  private readonly states: WeakMap<object, PortState>;
  private readonly transferables: Set<object>;
  readonly cloneError: (message: string) => Error;

  constructor(rt: Runtime, states: WeakMap<object, PortState>, transfer: Transfer, cloneError: (message: string) => Error) {
    this.rt = rt;
    this.states = states;
    this.ports = transfer.ports;
    this.transferables = transfer.transferables;
    this.cloneError = cloneError;
  }

  private defer(obj: object): number {
    const existing = this.deferredIndex.get(obj);
    if (existing !== undefined) return existing;
    const idx = this.deferred.push(obj) - 1;
    this.deferredIndex.set(obj, idx);
    return idx;
  }

  commitAll(): void {
    for (let i = 0; i < this.commits.length; i++) this.commits[i]();
    this.commits.length = 0;
  }

  isHostObject(obj: object): boolean {
    if (this.states.has(obj)) return true;
    if (this.rt.getTransferMode(obj) !== undefined) {
      return !(obj instanceof ArrayBuffer) && !isArrayBuffer(obj);
    }
    const o = obj as AnyObject;
    return nativeCloners.has(obj) || typeof o[NATIVE_TRANSFER] === 'function' || typeof o[NATIVE_CLONE] === 'function';
  }

  writeHostObject(ser: ValueSerializer, obj: object): void {
    const st = this.states.get(obj);
    if (st) {
      const i = this.ports.indexOf(st);
      if (i < 0) throw this.cloneError(TRANSFER_NEEDED);
      if (st.done || st.closing) throw this.cloneError('MessagePort in transfer list is already detached');
      ser.writeUint32(KIND_PORT);
      ser.writeUint32(i);
      return;
    }
    const { symbols } = this.rt;
    const o = obj as AnyObject;
    const rawMode = this.rt.getTransferMode(obj);
    const cloner = nativeCloners.get(obj);
    if (cloner || typeof o[NATIVE_CLONE] === 'function') {
      if (rawMode !== undefined && (rawMode & CLONEABLE) === 0) throw this.cloneError(CLONE_UNSUPPORTED);
      ser.writeUint32(KIND_NATIVE);
      ser.writeValue(cloner ? cloner() : o[NATIVE_CLONE]());
      return;
    }
    if (typeof o[NATIVE_TRANSFER] === 'function') {
      if (!this.transferables.has(obj)) throw this.cloneError(TRANSFER_NEEDED);
      ser.writeUint32(KIND_TRANSFERRED);
      ser.writeUint32(this.defer(obj));
      return;
    }
    const mode = (rawMode ?? 0) | 0;
    if (this.transferables.has(obj)) {
      ser.writeUint32(KIND_TRANSFERRED);
      ser.writeUint32(this.defer(obj));
      return;
    }
    if (mode & CLONEABLE) {
      const r = o[symbols.messaging_clone_symbol]() as { data: unknown; deserializeInfo: string };
      ser.writeUint32(KIND_TRANSFERABLE);
      ser.writeValue(r.deserializeInfo);
      ser.writeValue(r.data);
      return;
    }
    throw this.cloneError(mode & TRANSFERABLE ? TRANSFER_NEEDED : CLONE_UNSUPPORTED);
  }

  /** Phase 2: executes [NATIVE_TRANSFER]() or [kTransfer]() after main value serialization succeeded. */
  writeDeferredTransfer(ser: ValueSerializer, obj: object): void {
    const o = obj as AnyObject;
    if (typeof o[NATIVE_TRANSFER] === 'function') {
      const spec = o[NATIVE_TRANSFER]() as NativeTransfer;
      if (spec.fds) {
        for (let i = 0; i < spec.fds.length; i++) if (spec.fds[i] >= 0) this.fds.push(spec.fds[i]);
      }
      if (spec.commit) this.commits.push(spec.commit);
      ser.writeUint32(KIND_NATIVE);
      ser.writeValue({ binding: spec.binding, ctor: spec.ctor, args: spec.args });
      return;
    }
    const r = o[this.rt.symbols.messaging_transfer_symbol]() as { data: unknown; deserializeInfo: string };
    ser.writeUint32(KIND_TRANSFERABLE);
    ser.writeValue(r.deserializeInfo);
    ser.writeValue(r.data);
  }

  sharedArrayBufferId(sab: SharedArrayBuffer): number {
    const i = this.sabs.indexOf(sab);
    return i >= 0 ? i : this.sabs.push(sab) - 1;
  }

  hostCarriedId(obj: object): number {
    return this.carried.push(obj) - 1;
  }
}

class Incoming implements DeserializeDelegate {
  private readonly rt: Runtime;
  private readonly ports: AnyObject[];
  private readonly sabs: SharedArrayBuffer[];
  private readonly carried: object[];
  private readonly createObject: () => ((info: string) => AnyObject) | null;
  private readonly moved: boolean;
  private entries: Uint8Array[] = [];
  private buffers?: ArrayBuffer[];
  private resolved: (object | undefined)[] = [];
  contextUnavailable = false;
  readonly discardedFds: number[] = [];

  constructor(
    rt: Runtime,
    ports: AnyObject[],
    sabs: SharedArrayBuffer[],
    carried: object[],
    createObject: () => ((info: string) => AnyObject) | null,
    moved: boolean,
  ) {
    this.rt = rt;
    this.ports = ports;
    this.sabs = sabs;
    this.carried = carried;
    this.createObject = createObject;
    this.moved = moved;
  }

  setEnvelope(entries: Uint8Array[], buffers?: ArrayBuffer[]): void {
    this.entries = entries;
    this.buffers = buffers;
    this.resolved = new Array(entries.length);
  }

  sharedArrayBuffer(id: number): SharedArrayBuffer | undefined {
    return this.sabs[id];
  }

  private readHostPayload(des: ValueDeserializer, kind: number): object {
    if (kind === KIND_NATIVE) {
      const { binding, ctor, args } = des.readValue() as NativeTransfer;
      if (this.moved) {
        this.contextUnavailable = true;
        if (binding === 'fs' && ctor === 'FileHandle' && typeof args[0] === 'number' && args[0] >= 0) {
          this.discardedFds.push(args[0]);
        } else if (binding === 'tcp_wrap' && ctor === 'TCP' && typeof args[1] === 'number' && args[1] >= 0) {
          this.discardedFds.push(args[1]);
        }
        return {};
      }
      return new (this.rt.binding(binding)[ctor] as new (...a: unknown[]) => object)(...args);
    }
    const info = des.readValue() as string;
    const data = des.readValue();
    if (this.moved) {
      this.contextUnavailable = true;
      return {};
    }
    const obj = this.createObject()!(info);
    obj[this.rt.symbols.messaging_deserialize_symbol](data);
    return obj;
  }

  private resolveTransferred(idx: number): object {
    const cached = this.resolved[idx];
    if (cached !== undefined) return cached;
    const bytes = this.entries[idx];
    if (!bytes) throw new Error('Unable to deserialize cloned data.');
    const des = new ValueDeserializer(bytes, this);
    if (this.buffers) this.buffers.forEach((ab, i) => des.transferArrayBuffer(i, ab));
    des.readHeader();
    const obj = this.readHostPayload(des, des.readUint32());
    this.resolved[idx] = obj;
    return obj;
  }

  readHostObject(des: ValueDeserializer): object {
    const kind = des.readUint32();
    if (kind === KIND_PORT) {
      const port = this.ports[des.readUint32()];
      if (!port) throw new Error('Unable to deserialize cloned data.');
      return port;
    }
    if (kind === KIND_TRANSFERRED) {
      return this.resolveTransferred(des.readUint32());
    }
    return this.readHostPayload(des, kind);
  }

  hostCarried(id: number): object {
    return this.carried[id];
  }
}
