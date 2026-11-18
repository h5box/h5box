// One connection's messages, for either side: JSON messages (cut into PART
// frames when they are larger than the other side takes in one frame),
// DATA frames of byte streams with credit, a ping while idle and a deadline
// for silence, and the limits each side set (protocol.ts).

import { CLOSE, DATA, HANDSHAKE_LIMITS, HEADER, PART, RemoteError, decodeFrame, encodeFrame, utf8Length, type Limits, type Message } from './protocol.ts';
import type { Transport } from './transport.ts';

/** Bytes waiting in the transport above which DATA and PART frames wait, and events are held. */
export const HIGH_WATER = 1 << 20;

export interface ChannelHandlers {
  message(msg: Message): void;
  data(id: number, chunk: Uint8Array, end: boolean): void;
  closed(code: number, reason: string): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

export class Channel {
  /** What this side accepts, and what the other side does (handshake limits until they are known). */
  local: Limits = HANDSHAKE_LIMITS;
  peer: Limits = HANDSHAKE_LIMITS;
  closed: { code: number; reason: string } | null = null;
  private readonly transport: Transport;
  private readonly handlers: ChannelHandlers;
  /** The PART message being put together. */
  private parts: Uint8Array[] = [];
  private partBytes = 0;
  private partId = -1;
  private nextPart = 1;
  /** Sends of PART messages, one at a time. */
  private partQueue: Promise<void> = Promise.resolve();
  private heard = performance.now();
  private pinger: ReturnType<typeof setInterval> | null = null;

  constructor(transport: Transport, handlers: ChannelHandlers) {
    this.transport = transport;
    this.handlers = handlers;
    transport.listen({ message: (d) => this.receive(d), close: (code, reason) => this.ended(code, reason) });
  }

  /** Sends a ping every `pingMs` and closes the connection after `silenceMs` without a message. */
  heartbeat(pingMs: number, silenceMs = pingMs * 3): void {
    if (this.pinger || this.closed) return;
    this.pinger = setInterval(() => {
      if (performance.now() - this.heard > silenceMs) this.close(CLOSE.TIMEOUT, 'the other side stopped answering');
      else this.sendNow({ t: 'ping' });
    }, pingMs);
    unref(this.pinger);
  }

  /** Whether the transport holds more than HIGH_WATER bytes not yet sent. */
  congested(): boolean {
    return this.transport.bufferedAmount() > HIGH_WATER;
  }

  private async writable(): Promise<void> {
    while (this.congested()) {
      if (this.closed) break;
      await sleep(10);
    }
    if (this.closed) throw new RemoteError('disconnected', `the connection closed (${this.closed.code}${this.closed.reason ? `: ${this.closed.reason}` : ''})`);
  }

  /**
   * Sends a message. A small one goes at once (so messages keep their
   * order); one larger than the other side's frame goes as PART frames, after
   * the large ones before it, each frame as the transport drains. Resolves
   * once it is all handed to the transport.
   */
  send(msg: Message): Promise<void> {
    if (this.closed) return Promise.reject(new RemoteError('disconnected', 'the connection is closed'));
    const text = JSON.stringify(msg);
    const size = utf8Length(text);
    if (size <= this.peer.frame) {
      this.transport.send(text);
      return Promise.resolve();
    }
    if (size > this.peer.message) {
      return Promise.reject(new RemoteError('too_large', `a message of ${size} bytes is over the other side's limit of ${this.peer.message}`));
    }
    const bytes = encoder.encode(text);
    const id = this.nextPart++ >>> 0;
    const run = this.partQueue.then(async () => {
      const step = this.peer.frame - HEADER;
      for (let at = 0; at < bytes.byteLength; at += step) {
        await this.writable();
        this.transport.send(encodeFrame(PART, id, at + step >= bytes.byteLength, bytes.subarray(at, at + step)));
      }
    });
    this.partQueue = run.catch(() => {});
    return run;
  }

  /** Sends a small message now, whatever is under way; false if the connection is closed. */
  sendNow(msg: Message): boolean {
    if (this.closed) return false;
    this.transport.send(JSON.stringify(msg));
    return true;
  }

  /** Sends DATA frames: `chunk` cut to the other side's frame size, each waiting for `take` (one credit). */
  async sendData(id: number, chunk: Uint8Array, end: boolean, take: () => Promise<void>): Promise<void> {
    const step = this.peer.frame - HEADER;
    let at = 0;
    do {
      const piece = chunk.subarray(at, at + step);
      at += step;
      const last = end && at >= chunk.byteLength;
      await take();
      await this.writable();
      this.transport.send(encodeFrame(DATA, id, last, piece));
    } while (at < chunk.byteLength);
  }

  close(code: number = CLOSE.NORMAL, reason = ''): void {
    if (this.closed) return;
    this.transport.close(code, reason);
    this.ended(code, reason);
  }

  private ended(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    if (this.pinger) clearInterval(this.pinger);
    this.parts = [];
    this.handlers.closed(code, reason);
  }

  private fail(reason: string): void {
    this.close(CLOSE.PROTOCOL, reason);
  }

  private receive(data: string | Uint8Array): void {
    if (this.closed) return;
    this.heard = performance.now();
    try {
      if (typeof data === 'string') {
        if (utf8Length(data) > this.local.frame) return this.fail(`a frame over ${this.local.frame} bytes`);
        return this.deliver(data);
      }
      if (data.byteLength > this.local.frame) return this.fail(`a frame over ${this.local.frame} bytes`);
      if (this.local === HANDSHAKE_LIMITS) return this.fail('a binary frame before the handshake');
      const f = decodeFrame(data);
      if (f.kind === DATA) return this.handlers.data(f.id, f.payload, f.end);
      if (this.partId === -1) this.partId = f.id;
      else if (f.id !== this.partId) return this.fail('PART frames of two messages at once');
      this.partBytes += f.payload.byteLength;
      if (this.partBytes > this.local.message) return this.fail(`a message over ${this.local.message} bytes`);
      this.parts.push(f.payload.slice());
      if (!f.end) return;
      const whole = new Uint8Array(this.partBytes);
      let at = 0;
      for (const p of this.parts) {
        whole.set(p, at);
        at += p.byteLength;
      }
      this.parts = [];
      this.partBytes = 0;
      this.partId = -1;
      this.deliver(decoder.decode(whole));
    } catch (err) {
      this.fail(String((err as Error)?.message ?? err));
    }
  }

  private deliver(text: string): void {
    const msg = JSON.parse(text) as Message;
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') throw new Error('a message without a type');
    if (msg.t === 'ping') return;
    this.handlers.message(msg);
  }
}

/** The sending end of a byte stream: DATA frames as the receiver's credit allows. */
export class OutStream {
  private credit: number;
  private waiting: { resolve(): void; reject(err: Error): void } | null = null;
  private failed: Error | null = null;
  private readonly channel: Channel;
  readonly id: number;

  constructor(channel: Channel, id: number) {
    this.channel = channel;
    this.id = id;
    this.credit = channel.peer.credit;
  }

  grant(n: number): void {
    if (!Number.isSafeInteger(n) || n < 1) return;
    this.credit += n;
    const w = this.waiting;
    this.waiting = null;
    w?.resolve();
  }

  /** Stops the stream: writes under way and to come reject with `err`. */
  fail(err: Error): void {
    this.failed ??= err;
    const w = this.waiting;
    this.waiting = null;
    w?.reject(err);
  }

  private take = async (): Promise<void> => {
    while (this.credit <= 0) {
      if (this.failed) throw this.failed;
      await new Promise<void>((resolve, reject) => (this.waiting = { resolve, reject }));
    }
    if (this.failed) throw this.failed;
    this.credit--;
  };

  write(chunk: Uint8Array, end = false): Promise<void> {
    return this.channel.sendData(this.id, chunk, end, this.take);
  }
}

/** The receiving end of a byte stream: chunks kept until taken, credit given back as they are. */
export class InStream {
  private readonly queue: { chunk: Uint8Array; end: boolean }[] = [];
  private waiting: ((v: null) => void) | null = null;
  private failed: Error | null = null;
  /** DATA frames the sender may still send, and those taken since credit was last given. */
  private allowed: number;
  private taken = 0;
  private readonly channel: Channel;
  readonly id: number;
  ended = false;

  constructor(channel: Channel, id: number) {
    this.channel = channel;
    this.id = id;
    this.allowed = channel.local.credit;
  }

  /** A DATA frame came; false if the sender had no credit for it (a protocol error). */
  push(chunk: Uint8Array, end: boolean): boolean {
    if (this.allowed <= 0) return false;
    this.allowed--;
    this.queue.push({ chunk: chunk.slice(), end });
    const w = this.waiting;
    this.waiting = null;
    w?.(null);
    return true;
  }

  fail(err: Error): void {
    this.failed ??= err;
    const w = this.waiting;
    this.waiting = null;
    w?.(null);
  }

  /** The next chunk, waiting for it; null after the end. Gives credit back in batches. */
  async next(): Promise<Uint8Array | null> {
    while (this.queue.length === 0) {
      if (this.failed) throw this.failed;
      if (this.ended) return null;
      await new Promise<null>((resolve) => (this.waiting = resolve));
    }
    const { chunk, end } = this.queue.shift()!;
    if (end) this.ended = true;
    else if (++this.taken >= Math.max(1, Math.floor(this.channel.local.credit / 4))) {
      this.allowed += this.taken;
      this.channel.sendNow({ t: 'credit', id: this.id, n: this.taken });
      this.taken = 0;
    }
    return chunk;
  }
}
