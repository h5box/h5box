// One client of the display: its connection, its objects, the messages it sends and the events it is sent.
//
// A client is not trusted. A message that does not parse, names an object it does not have or one of another
// interface, reuses an id, or breaks a rule of an interface gets wl_display.error, and the client is dropped
// (its connection closed, its objects destroyed, its descriptors let go): no other client and nothing of the
// host's notices. So does going past the limits below.

import type { ClientConnection, FileHandle } from './host.ts';
import { ERR } from './protocol.ts';
import { decodeArgs, encodeMessage, INTERFACES, MAX_MESSAGE, ProtocolError, type Interface, type Message } from './wire.ts';

/** Objects one client may have at once. */
export const MAX_OBJECTS = 16384;
/** Descriptors a client may have sent ahead of the messages that take them. */
const MAX_PENDING_FILES = 64;
/** Bytes of events waiting for a client that does not read them; past it, the client is dropped. */
const MAX_UNSENT = 4 << 20;
/** The first id the server would give out: ids from it on are not the client's to choose. */
const SERVER_IDS = 0xff000000;

export type Handler = (...args: any[]) => void;

/** An object of a client's. */
export class Resource {
  readonly client: Client;
  readonly id: number;
  readonly iface: Interface;
  readonly version: number;
  /** What its requests do, by name; a request it has no entry for is accepted and does nothing. */
  impl: Record<string, Handler> = {};
  /** Called once when it goes: destroyed by the client, by the display, or with the client. */
  onDestroy: (() => void) | null = null;
  destroyed = false;

  constructor(client: Client, id: number, iface: Interface, version: number) {
    this.client = client;
    this.id = id;
    this.iface = iface;
    this.version = version;
  }

  /** Sends event `name` (not if the client has the object at a version older than the event). */
  post(name: string, ...args: unknown[]): void {
    if (this.destroyed) return;
    const opcode = this.iface.eventIndex.get(name)!;
    const message = this.iface.events[opcode];
    if (message.since <= this.version) this.client.queue(this.id, opcode, message, args);
  }

  /** Destroys the object: the client is told an id of its own is free again (wl_display.delete_id; the server's need not be). */
  destroy(): void {
    if (this.destroyed) return;
    this.client.remove(this);
    if (this.id < SERVER_IDS) this.client.display.post('delete_id', this.id);
  }

  /** A protocol error of this object's interface: the client is dropped. */
  fail(code: number, message: string): never {
    throw new ProtocolError(this.id, code, message);
  }
}

export interface ClientHost {
  release(file: FileHandle): void;
  /** The client is gone (its objects destroyed). */
  gone(client: Client): void;
  log(message: string): void;
}

export class Client {
  readonly conn: ClientConnection;
  readonly objects = new Map<number, Resource>();
  /** wl_display, object 1. */
  readonly display: Resource;
  private readonly host: ClientHost;
  private pending: Uint8Array = new Uint8Array(0);
  /** Descriptors received and not taken by a message yet. */
  private files: FileHandle[] = [];
  private out: Uint8Array[] = [];
  private outFiles: FileHandle[] = [];
  /** Handles the display made to hand over, let go once what is queued is sent (releaseAfterSend). */
  private owned: FileHandle[] = [];
  /** The next id of an object the server makes (an event's new id), as libwayland gives them: in order from SERVER_IDS. */
  private nextServerId = SERVER_IDS;
  /** Bytes handed to the connection and not taken by the client's side yet. */
  private unsent = 0;
  private sending: Promise<void> = Promise.resolve();
  private flushQueued = false;
  dead = false;

  constructor(conn: ClientConnection, host: ClientHost) {
    this.conn = conn;
    this.host = host;
    this.display = new Resource(this, 1, INTERFACES.get('wl_display')!, 1);
    this.objects.set(1, this.display);
  }

  get pid(): number {
    return this.conn.pid;
  }

  /** Reads and serves messages until the connection ends or the client is dropped. */
  async run(): Promise<void> {
    try {
      while (!this.dead) {
        const { data, files } = await this.conn.receive();
        if (this.dead) {
          for (const f of files) this.host.release(f);
          break;
        }
        this.files.push(...files);
        if (data.byteLength === 0) break;
        if (this.files.length > MAX_PENDING_FILES) throw new ProtocolError(1, ERR.display.noMemory, 'too many file descriptors');
        this.pending = this.pending.byteLength ? concat([this.pending, data]) : data;
        this.dispatch();
        this.flush();
      }
    } catch (err) {
      this.failWith(err);
    }
    this.drop();
  }

  /** Serves every whole message received. */
  private dispatch(): void {
    let p = 0;
    const buf = this.pending;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    while (!this.dead && buf.byteLength - p >= 8) {
      const word = view.getUint32(p + 4, true);
      const size = word >>> 16;
      if (size < 8 || size % 4 !== 0 || size > MAX_MESSAGE) throw new ProtocolError(1, ERR.display.invalidMethod, `bad message size ${size}`);
      if (buf.byteLength - p < size) break;
      this.request(view.getUint32(p, true), word & 0xffff, new DataView(buf.buffer, buf.byteOffset + p + 8, size - 8));
      p += size;
    }
    this.pending = p === buf.byteLength ? new Uint8Array(0) : buf.slice(p);
  }

  /**
   * Serves one request: objects looked up and checked, new objects made (wl_registry.bind's by its handler),
   * then its handler, which owns the descriptors it is given; until then a failure lets them go.
   */
  private request(id: number, opcode: number, body: DataView): void {
    const res = this.objects.get(id);
    if (!res) throw new ProtocolError(1, ERR.display.invalidObject, `invalid object ${id}`);
    const message = res.iface.requests[opcode];
    if (!message || message.since > res.version) throw new ProtocolError(1, ERR.display.invalidMethod, `invalid method ${opcode} of ${res.iface.name}@${id}`);
    const raw = decodeArgs(id, message, body, this.files);
    const args: unknown[] = [];
    try {
      message.args.forEach((arg, i) => {
        const v = raw[i];
        if (arg.type === 'o') {
          if (v === 0 && !arg.nullable) throw new ProtocolError(1, ERR.display.invalidObject, `${message.name}: null object`);
          const obj = v === 0 ? null : this.objects.get(v as number);
          if (obj === undefined || (obj && arg.iface && obj.iface.name !== arg.iface)) throw new ProtocolError(1, ERR.display.invalidObject, `${message.name}: invalid object ${v}`);
          args.push(obj);
        } else if (arg.type === 'n' && arg.iface) {
          args.push(this.create(v as number, INTERFACES.get(arg.iface)!, res.version));
        } else args.push(v);
      });
    } catch (err) {
      message.args.forEach((arg, i) => arg.type === 'h' && this.host.release(raw[i] as FileHandle));
      throw err;
    }
    const handler = res.impl[message.name];
    if (handler) handler(...args);
    else message.args.forEach((arg, i) => arg.type === 'h' && this.host.release(raw[i] as FileHandle));
  }

  /** Makes object `id` of `iface` at `version` (a new id from the client): it must be free and the client's to give. */
  create(id: number, iface: Interface, version: number): Resource {
    if (id === 0 || id >= SERVER_IDS || this.objects.has(id)) throw new ProtocolError(1, ERR.display.invalidObject, `invalid new id ${id}`);
    if (this.objects.size >= MAX_OBJECTS) throw new ProtocolError(1, ERR.display.noMemory, 'too many objects');
    const res = new Resource(this, id, iface, version);
    this.objects.set(id, res);
    return res;
  }

  /** Makes an object of the server's (one an event introduces) of `iface` at `version`. */
  createServer(iface: Interface, version: number): Resource {
    if (this.objects.size >= MAX_OBJECTS) throw new ProtocolError(1, ERR.display.noMemory, 'too many objects');
    const res = new Resource(this, this.nextServerId++, iface, version);
    this.objects.set(res.id, res);
    return res;
  }

  /** Lets go of `file`, a handle the display made and an event queued now hands over, once that is sent. */
  releaseAfterSend(file: FileHandle): void {
    if (this.dead || this.out.length === 0) this.host.release(file);
    else this.owned.push(file);
  }

  /** @internal Resource.destroy(). */
  remove(res: Resource): void {
    res.destroyed = true;
    if (this.objects.get(res.id) === res) this.objects.delete(res.id);
    res.onDestroy?.();
  }

  /** @internal Resource.post(). */
  queue(id: number, opcode: number, message: Message, args: unknown[]): void {
    if (this.dead) return;
    this.out.push(encodeMessage(id, opcode, message, args, this.outFiles));
    if (!this.flushQueued) {
      this.flushQueued = true;
      queueMicrotask(() => this.flush());
    }
  }

  /** Sends what is queued. */
  flush(): void {
    this.flushQueued = false;
    if (this.dead || this.out.length === 0) return;
    const data = this.out.length === 1 ? this.out[0] : concat(this.out);
    const files = this.outFiles;
    const owned = this.owned;
    this.out = [];
    this.outFiles = [];
    this.owned = [];
    this.unsent += data.byteLength;
    if (this.unsent > MAX_UNSENT) {
      for (const f of owned) this.host.release(f);
      this.host.log(`display: process ${this.pid} does not read its events: dropped`);
      this.drop();
      return;
    }
    this.sending = this.sending.then(() =>
      this.conn
        .send(data, files)
        .then(
          () => void (this.unsent -= data.byteLength),
          () => this.drop(),
        )
        .finally(() => {
          for (const f of owned) this.host.release(f);
        }),
    );
  }

  /** Posts the error a request ended with: the client's (ProtocolError), or the display's own (implementation). */
  failWith(err: unknown): void {
    if (err instanceof ProtocolError) this.postError(err.object, err.code, err.message);
    else {
      this.host.log(`display: process ${this.pid}: ${(err as Error)?.stack ?? err}`);
      this.postError(1, ERR.display.implementation, 'internal error');
    }
  }

  /** wl_display.error; the client is dropped, its connection closed once the error is sent. */
  postError(object: number, code: number, message: string): void {
    if (this.dead) return;
    this.display.post('error', object, code, message);
    this.flush();
    this.drop(false);
    void this.sending.finally(() => this.conn.close());
  }

  /** Drops the client: its objects are destroyed (with no events), its descriptors let go. */
  drop(close = true): void {
    if (this.dead) return;
    this.dead = true;
    // One that fails leaves the others to go, and the host to hear of it (K12).
    for (const res of [...this.objects.values()].reverse()) {
      try {
        this.remove(res);
      } catch (err) {
        this.host.log(`display: process ${this.pid}: ${(err as Error)?.stack ?? err}`);
      }
    }
    for (const f of this.files.splice(0)) this.host.release(f);
    for (const f of this.owned.splice(0)) this.host.release(f);
    this.out = [];
    this.outFiles = [];
    if (close) this.conn.close();
    this.host.gone(this);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const out = new Uint8Array(n);
  n = 0;
  for (const p of parts) {
    out.set(p, n);
    n += p.byteLength;
  }
  return out;
}
