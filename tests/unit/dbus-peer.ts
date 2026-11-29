// A D-Bus client for the unit tests of the session bus (src/display/bus.ts, portal.ts): a connection of the test's
// own (ClientConnection), the bytes it writes going to the bus, and what the bus sends parsed into SASL lines and
// messages. It speaks the wire format through src/display/dbus-wire.ts; clients that are not ours are in the
// integration tests (tests/integration/session-bus.test.ts).

import type { ClientConnection, FileHandle } from '../../src/display/host.ts';
import { CALL, decodeMessage, encodeMessage, ERROR, messageLength, RETURN, type Message, type Outgoing, type Value } from '../../src/display/dbus-wire.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Polls `cond` until it gives something (or `ms` pass). */
export async function until<T>(cond: () => T | undefined | null | false, what: string, ms = 2000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const v = cond();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await tick();
  }
}

export class Peer implements ClientConnection {
  readonly pid: number;
  /** Resolves once we read what the bus sent and looked for more (ClientConnection.idle): at once, unless the test says. */
  idle?: (ms: number) => Promise<void>;
  /** Its user: 1000 unless the test says. */
  uid: number | undefined = 1000;
  closed = false;
  /** What the bus sent: its SASL lines, its messages. */
  readonly lines: string[] = [];
  readonly messages: Message[] = [];
  /** Bytes sent to us, all of them (sendLimit: the most it takes before it stops reading). */
  received = 0;
  sendLimit = Infinity;
  private stalled: (() => void)[] = [];
  private pending = new Uint8Array(0);
  /** What we wrote that the bus did not take yet, from `taken` on. */
  private inbox: { data: Uint8Array; files: FileHandle[] }[] = [];
  private taken = 0;
  private waiting: ((m: { data: Uint8Array; files: FileHandle[] }) => void) | null = null;
  private serial = 1;
  name = '';

  constructor(pid = 7) {
    this.pid = pid;
  }

  // --- the bus's side (ClientConnection) ---

  receive(): Promise<{ data: Uint8Array; files: FileHandle[] }> {
    if (this.closed) return Promise.resolve({ data: new Uint8Array(0), files: [] });
    const m = this.inbox[this.taken];
    if (m) {
      if (++this.taken === this.inbox.length) this.inbox = [];
      if (!this.inbox.length) this.taken = 0;
      return Promise.resolve(m);
    }
    return new Promise((r) => (this.waiting = r));
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('closed');
    if (this.received + data.length > this.sendLimit) await new Promise<void>((r) => this.stalled.push(r));
    if (this.closed) throw new Error('closed');
    this.received += data.length;
    const joined = new Uint8Array(this.pending.length + data.length);
    joined.set(this.pending);
    joined.set(data, this.pending.length);
    this.pending = joined;
    this.parse();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.waiting?.({ data: new Uint8Array(0), files: [] });
    this.waiting = null;
    for (const s of this.stalled) s();
  }

  // --- the client's side ---

  /** Writes `data` to the bus (text as Latin-1), with descriptors `files`. */
  write(data: Uint8Array | string, files: FileHandle[] = []): void {
    const m = { data: typeof data === 'string' ? Uint8Array.from(data, (c) => c.charCodeAt(0)) : data, files };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w(m);
    } else this.inbox.push(m);
  }

  /** The client stops (the process ends): the bus reads its end. */
  hangUp(): void {
    this.write(new Uint8Array(0));
  }

  private parse(): void {
    for (;;) {
      const b = this.pending;
      if (!b.length) return;
      if (b[0] === 0x6c || b[0] === 0x42) {
        if (b.length < 16) return;
        const n = messageLength(b, 1 << 27);
        if (b.length < n) return;
        const m = decodeMessage(b.slice(0, n));
        if (m) this.messages.push(m);
        this.pending = b.slice(n);
      } else {
        const end = b.findIndex((c, i) => c === 13 && b[i + 1] === 10);
        if (end < 0) return;
        this.lines.push(String.fromCharCode(...b.subarray(0, end)));
        this.pending = b.slice(end + 2);
      }
    }
  }

  /** A message from us, encoded (`serial` given unless set). */
  encode(m: Omit<Outgoing, 'serial'> & { serial?: number }): Uint8Array {
    return encodeMessage({ ...m, serial: m.serial ?? this.serial++ } as Outgoing);
  }

  /** Sends a call; its serial. */
  call(dest: string, path: string, iface: string | undefined, member: string, sig = '', body: Value[] = [], flags = 0): number {
    const serial = this.serial++;
    this.write(encodeMessage({ type: CALL, serial, dest, path, iface, member, sig, body, flags }));
    return serial;
  }

  /** The reply to call `serial` (a return or an error), once it comes. */
  reply(serial: number, ms?: number): Promise<Message> {
    return until(() => this.messages.find((m) => (m.type === RETURN || m.type === ERROR) && m.replySerial === serial), `the reply to call ${serial}`, ms);
  }

  /** Calls and waits for the reply. */
  async ask(dest: string, path: string, iface: string | undefined, member: string, sig = '', body: Value[] = []): Promise<Message> {
    return this.reply(this.call(dest, path, iface, member, sig, body));
  }

  /** Calls the bus. */
  bus(member: string, sig = '', body: Value[] = []): Promise<Message> {
    return this.ask('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', member, sig, body);
  }

  /** SASL EXTERNAL as libdbus does it, BEGIN, Hello: our unique name. */
  async hello(): Promise<string> {
    this.write('\0AUTH EXTERNAL 30\r\nNEGOTIATE_UNIX_FD\r\nBEGIN\r\n');
    const r = await this.bus('Hello');
    if (r.type !== RETURN) throw new Error(`Hello: ${r.error}`);
    this.name = r.body[0] as string;
    return this.name;
  }

  /** The signal matching `test`, once it came. */
  signal(test: (m: Message) => boolean, what: string, ms?: number): Promise<Message> {
    return until(() => this.messages.find((m) => m.type === 4 && test(m)), what, ms);
  }
}
