// The box's session bus (docs/display.md 会话总线与 portal): a D-Bus message bus at $XDG_RUNTIME_DIR/bus, enough for
// what programs' client libraries do (libdbus, zbus, GDBus, sd-bus): SASL EXTERNAL, Hello, names with their owners,
// match rules, unicast and broadcast routing, replies only to calls made, the bus's own methods. Services of the
// display's own (portal.ts) are connections of the bus too (service()).
//
// Any program in the box may connect: every byte is untrusted. Messages, SASL lines, connections, match rules, names
// and calls awaiting replies are bounded (LIMITS); a connection that breaks the protocol or a bound, or does not read
// what it is sent, is closed alone. Every call is answered: by its callee, an error of the bus's, or NoReply when the
// callee goes. Not here: descriptor passing (NEGOTIATE_UNIX_FD is answered ERROR), activation, queueing for names,
// eavesdropping and monitors, policy.

import type { ClientConnection } from './host.ts';
import { CALL, decodeMessage, encodeBody, encodeMessage, ERROR, readBody, isBusName, isInterface, isMember, isPath, messageLength, NO_REPLY_EXPECTED, RETURN, SIGNAL, splitSignature, TYPE_NAMES, WireError, type Message, type Outgoing, type Value } from './dbus-wire.ts';

export const DRIVER = 'org.freedesktop.DBus';
const DRIVER_PATH = '/org/freedesktop/DBus';
export const ERR = (name: string): string => `org.freedesktop.DBus.Error.${name}`;

export const LIMITS = {
  /** A message's bytes, header and body. */
  message: 1 << 20,
  /** Connections at once (the display's services not counted). */
  connections: 128,
  /** A SASL line's bytes, and the commands before BEGIN. */
  saslLine: 1024,
  saslCommands: 16,
  /** Match rules of a connection, of all connections; a rule's characters, its argN keys. */
  rules: 512,
  allRules: 2048,
  ruleText: 1024,
  ruleArgs: 8,
  /** Well-known names a connection owns. */
  names: 64,
  /** Calls a connection made that wait for their replies. */
  replies: 128,
  /**
   * Bytes the bus holds for a connection: what it was sent and did not read yet, and the message it sends that has not
   * come to its end. Past them, it is closed (twice a message's bound).
   */
  queued: 2 << 20,
  /** Such bytes of all connections: past them, the one with the most is closed. */
  allQueued: 32 << 20,
};

/** A name nobody in the box may take: the bus's own, and the portal's (portal.ts takes it while a page is attached). */
const RESERVED = new Set([DRIVER, 'org.freedesktop.portal.Desktop']);

/** A match rule (D-Bus specification, "Match Rules"), parsed; `text` is its canonical form, for RemoveMatch. */
export interface Rule {
  text: string;
  type?: number;
  sender?: string;
  iface?: string;
  member?: string;
  path?: string;
  pathNamespace?: string;
  dest?: string;
  args: { n: number; kind: '' | 'path' | 'namespace'; value: string }[];
}

/** Parses match rule `text`; throws a WireError for a malformed one. */
export function parseRule(text: string): Rule {
  if (text.length > LIMITS.ruleText) throw new WireError(`a match rule of ${text.length} characters`);
  const pairs = new Map<string, string>();
  let i = 0;
  while (i < text.length) {
    const eq = text.indexOf('=', i);
    if (eq < 0) throw new WireError('a key without a value');
    const key = text.slice(i, eq).trim();
    let value = '';
    let quoted = false;
    let j = eq + 1;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "'") quoted = !quoted;
      else if (!quoted && c === '\\' && text[j + 1] === "'") {
        value += "'";
        j++;
      } else if (!quoted && c === ',') break;
      else value += c;
    }
    if (quoted) throw new WireError('an unclosed quote');
    if (pairs.has(key)) throw new WireError(`key ${key} twice`);
    pairs.set(key, value);
    i = j + 1;
  }
  const rule: Rule = { text: '', args: [] };
  for (const [key, value] of pairs) {
    switch (key) {
      case 'type': {
        const t = TYPE_NAMES.indexOf(value as never);
        if (t < 1) throw new WireError(`type ${value}`);
        rule.type = t;
        break;
      }
      case 'sender':
      case 'destination':
        if (!isBusName(value) && value !== DRIVER) throw new WireError(`${key} ${value}`);
        if (key === 'sender') rule.sender = value;
        else rule.dest = value;
        break;
      case 'interface':
        if (!isInterface(value)) throw new WireError(`interface ${value}`);
        rule.iface = value;
        break;
      case 'member':
        if (!isMember(value)) throw new WireError(`member ${value}`);
        rule.member = value;
        break;
      case 'path':
      case 'path_namespace':
        if (!isPath(value)) throw new WireError(`${key} ${value}`);
        if (key === 'path') rule.path = value;
        else rule.pathNamespace = value;
        break;
      case 'eavesdrop':
        // There is no eavesdropping here: the rule matches what is the connection's to see anyway.
        if (value !== 'true' && value !== 'false') throw new WireError(`eavesdrop ${value}`);
        break;
      default: {
        const m = /^arg(\d{1,2})(path|namespace)?$/.exec(key);
        const n = m ? Number(m[1]) : -1;
        if (!m || n > 63 || (m[2] === 'namespace' && n !== 0)) throw new WireError(`key ${key}`);
        if (rule.args.length >= LIMITS.ruleArgs) throw new WireError(`more than ${LIMITS.ruleArgs} argN keys`);
        rule.args.push({ n, kind: (m[2] ?? '') as Rule['args'][number]['kind'], value });
      }
    }
  }
  if (rule.path !== undefined && rule.pathNamespace !== undefined) throw new WireError('both path and path_namespace');
  rule.text = [...pairs].filter(([k]) => k !== 'eavesdrop').sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  return rule;
}

/** A message's arguments as match rules see them: the types of its signature, and its body. */
export interface Args {
  types: string[];
  body: Value[];
}

/**
 * Whether `rule` matches `msg`; `owner` gives a well-known name's owner, `args` the message's arguments (asked for only
 * by a rule with argN keys, and then once for all the rules a message is matched against).
 */
export function matches(rule: Rule, msg: Outgoing, owner: (name: string) => string | null, args: () => Args): boolean {
  if (rule.type !== undefined && rule.type !== msg.type) return false;
  if (rule.sender !== undefined && msg.sender !== (rule.sender.startsWith(':') || rule.sender === DRIVER ? rule.sender : owner(rule.sender))) return false;
  if (rule.iface !== undefined && rule.iface !== msg.iface) return false;
  if (rule.member !== undefined && rule.member !== msg.member) return false;
  if (rule.path !== undefined && rule.path !== msg.path) return false;
  if (rule.pathNamespace !== undefined) {
    const ns = rule.pathNamespace;
    if (!msg.path || !(ns === '/' || msg.path === ns || msg.path.startsWith(`${ns}/`))) return false;
  }
  if (rule.dest !== undefined && rule.dest !== msg.dest) return false;
  if (!rule.args.length) return true;
  const { types, body } = args();
  for (const { n, kind, value } of rule.args) {
    const arg = body[n];
    if (typeof arg !== 'string') return false;
    if (kind === '') {
      if (types[n] !== 's' || arg !== value) return false;
    } else if (kind === 'path') {
      if (types[n] !== 's' && types[n] !== 'o') return false;
      if (!(arg === value || (value.endsWith('/') && arg.startsWith(value)) || (arg.endsWith('/') && value.startsWith(arg)))) return false;
    } else if (types[n] !== 's' || !(arg === value || arg.startsWith(`${value}.`))) return false;
  }
  return true;
}

/**
 * The bytes that came and are not taken yet, in one buffer that grows by doubling (to a message's bound and what one
 * read brings, unless more is needed) and goes back to its first size once empty: what it takes is in proportion to
 * the bytes, however small the pieces they come in.
 */
export class Bytes {
  private static readonly FIRST = 4096;
  private buf = new Uint8Array(Bytes.FIRST);
  private start = 0;
  private end = 0;

  get length(): number {
    return this.end - this.start;
  }

  /** The buffer's bytes (what it takes). */
  get capacity(): number {
    return this.buf.length;
  }

  push(data: Uint8Array): void {
    if (!data.length) return;
    if (this.end + data.length > this.buf.length) {
      const need = this.length + data.length;
      const into = need > this.buf.length ? new Uint8Array(Math.max(need, Math.min(this.buf.length * 2, LIMITS.message + 16))) : this.buf;
      if (into === this.buf) into.copyWithin(0, this.start, this.end);
      else into.set(this.buf.subarray(this.start, this.end));
      this.end = this.length;
      this.start = 0;
      this.buf = into;
    }
    this.buf.set(data, this.end);
    this.end += data.length;
  }

  /** The first `n` bytes (there are as many). */
  head(n: number): Uint8Array {
    return this.buf.subarray(this.start, this.start + n);
  }

  drop(n: number): void {
    this.start += n;
    if (this.start < this.end) return;
    this.start = this.end = 0;
    if (this.buf.length > Bytes.FIRST) this.buf = new Uint8Array(Bytes.FIRST);
  }
}

/** A connection of the bus: a process's, or one of the display's services (internal). */
interface Peer {
  /** Its unique name once it said Hello (a service: at once). */
  name: string | null;
  pid: number;
  rules: Rule[];
  names: Set<string>;
  /** Calls it made that wait for replies. */
  waiting: number;
  conn: ClientConnection | null;
  /** A service's: gets its messages, their bodies decoded with strings cut at `cap` bytes (dbus-wire.ts readBody). */
  deliver: ((msg: Message) => void) | null;
  cap?: number;
  /** A process's: what it was sent and has not read yet, and the sends in order; the buffer of a message it did not finish. */
  queued: number;
  partial: number;
  out: Promise<void>;
  closed: boolean;
}

/** A service of the display's own on the bus (portal.ts). */
export interface Service {
  /** Its unique name. */
  readonly name: string;
  /** Sends `msg` from it (its serial is given; replies only to calls it got). */
  send(msg: Omit<Outgoing, 'serial'>): void;
  /** Takes well-known `name` (false if another connection has it). */
  requestName(name: string): boolean;
  /** Leaves the bus: its names go, calls to it are answered NoReply. */
  close(): void;
  /**
   * Resolves once process `name`, having read all it was sent so far, looks for more (ClientConnection.idle), or `ms`
   * after it read it all without looking (at once for none, or a service).
   */
  idle(name: string, ms: number): Promise<void>;
  /** Whether connection `name` has a match rule that `msg` matches (Bus.onRule: when it adds one). */
  watches(name: string, msg: Omit<Outgoing, 'serial'>): boolean;
}

export class Bus {
  private readonly log: (message: string) => void;
  readonly guid: string;
  private next = 1;
  private serial = 1;
  private readonly peers = new Map<string, Peer>();
  private readonly owners = new Map<string, string>();
  /** Calls waiting for replies: `${caller} ${serial}` → the callee's unique name. */
  private readonly calls = new Map<string, string>();
  private connections = 0;
  /** The bytes the bus holds for all connections (LIMITS.allQueued); the match rules of all (LIMITS.allRules). */
  queued = 0;
  private rules = 0;
  /** Calls when a unique name leaves the bus; when one adds a match rule. */
  onGone: ((name: string) => void) | null = null;
  onRule: ((name: string) => void) | null = null;

  constructor(log: (message: string) => void = () => {}) {
    this.log = log;
    const id = new Uint8Array(16);
    crypto.getRandomValues(id);
    this.guid = [...id].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** The process connected as `name` (0 for none, or a service). */
  pidOf(name: string): number {
    return this.peers.get(name)?.pid ?? 0;
  }

  /** The unique name that owns `name` now, or null. */
  owner(name: string): string | null {
    if (name === DRIVER) return DRIVER;
    return name.startsWith(':') ? (this.peers.has(name) ? name : null) : (this.owners.get(name) ?? null);
  }

  /** Serves connection `conn` of a process until it ends. */
  async serve(conn: ClientConnection): Promise<void> {
    if (this.connections >= LIMITS.connections) {
      this.log(`bus: more than ${LIMITS.connections} connections: process ${conn.pid}'s is closed`);
      conn.close();
      return;
    }
    this.connections++;
    const peer: Peer = { name: null, pid: conn.pid, rules: [], names: new Set(), waiting: 0, conn, deliver: null, queued: 0, partial: 0, out: Promise.resolve(), closed: false };
    try {
      await this.read(peer, conn);
    } catch (err) {
      // What breaks the protocol, or a fault of the bus's own with what it sent: that connection alone ends.
      const what = err instanceof WireError ? err.message : `the bus failed: ${(err as Error)?.stack ?? err}`;
      this.log(`bus: process ${conn.pid}${peer.name ? ` (${peer.name})` : ''}: ${what}: its connection is closed`);
    } finally {
      this.connections--;
      this.drop(peer);
    }
  }

  /** Reads `conn` until it ends; a WireError for what breaks the protocol or a bound. */
  private async read(peer: Peer, conn: ClientConnection): Promise<void> {
    const bytes = new Bytes();
    const sasl = { nul: false, commands: 0, state: 'auth' as 'auth' | 'data' | 'begin' };
    let authed = false;
    for (;;) {
      const { data, files } = await conn.receive();
      if (files.length) throw new WireError('descriptors, which were not agreed');
      if (!data.length || peer.closed) return;
      bytes.push(data);
      while (!authed) {
        if (!sasl.nul) {
          if (!bytes.length) break;
          if (bytes.head(1)[0] !== 0) throw new WireError('the first byte is not NUL');
          sasl.nul = true;
          bytes.drop(1);
        }
        const text = bytes.length ? bytes.head(Math.min(bytes.length, LIMITS.saslLine + 2)) : new Uint8Array(0);
        const end = indexOfCrLf(text);
        if (end < 0) {
          if (bytes.length > LIMITS.saslLine) throw new WireError('a SASL line too long');
          break;
        }
        const line = String.fromCharCode(...text.subarray(0, end));
        bytes.drop(end + 2);
        if (!/^[\x20-\x7e]*$/.test(line)) throw new WireError('a SASL line that is not ASCII text');
        if (++sasl.commands > LIMITS.saslCommands) throw new WireError(`more than ${LIMITS.saslCommands} SASL commands`);
        const reply = this.sasl(sasl, line);
        if (reply === null) authed = true;
        else this.write(peer, new TextEncoder().encode(`${reply}\r\n`));
      }
      if (!authed) continue;
      while (bytes.length >= 16) {
        const n = messageLength(bytes.head(16), LIMITS.message);
        if (bytes.length < n) break;
        const msg = decodeMessage(bytes.head(n).slice());
        bytes.drop(n);
        if (msg) this.receive(peer, msg);
        if (peer.closed) return;
      }
      // What is left: a message not at its end yet, held in `bytes` (its buffer, while it has any), counted.
      const held = bytes.length ? bytes.capacity : 0;
      this.queued += held - peer.partial;
      peer.partial = held;
      if (!this.bound(peer)) return;
    }
  }

  /** The server's side of SASL (D-Bus specification, "Authentication Protocol"): the reply to `line`, or null for BEGIN. */
  private sasl(s: { state: 'auth' | 'data' | 'begin' }, line: string): string | null {
    const [command, ...args] = line.split(' ');
    const ok = `OK ${this.guid}`;
    switch (command) {
      case 'AUTH': {
        if (s.state !== 'auth') return 'ERROR';
        const [mech, initial] = args;
        if (mech !== 'EXTERNAL' || args.length > 2) return 'REJECTED EXTERNAL';
        if (initial === undefined) {
          s.state = 'data';
          return 'DATA';
        }
        if (!identity(initial)) return 'REJECTED EXTERNAL';
        s.state = 'begin';
        return ok;
      }
      case 'DATA':
        if (s.state !== 'data') return 'ERROR';
        if (args.length > 1 || (args.length === 1 && args[0] !== '' && !identity(args[0]))) {
          s.state = 'auth';
          return 'REJECTED EXTERNAL';
        }
        s.state = 'begin';
        return ok;
      case 'BEGIN':
        if (s.state !== 'begin') return 'ERROR';
        return null;
      case 'NEGOTIATE_UNIX_FD':
        return s.state === 'begin' ? 'ERROR descriptor passing is not supported' : 'ERROR';
      case 'CANCEL':
      case 'ERROR':
        s.state = 'auth';
        return 'REJECTED EXTERNAL';
      default:
        return 'ERROR';
    }
  }

  /** A display's service, on the bus at once under a unique name; `deliver` gets what is sent to it (strings past `cap` bytes cut). */
  service(deliver: (msg: Message) => void, cap = Infinity): Service {
    const name = `:1.${this.next++}`;
    const peer: Peer = { name, pid: 0, rules: [], names: new Set(), waiting: 0, conn: null, deliver, cap, queued: 0, partial: 0, out: Promise.resolve(), closed: false };
    this.peers.set(name, peer);
    this.ownerChanged(name, '', name);
    return {
      name,
      send: (msg) => {
        if (!peer.closed) this.route(peer, { ...msg, serial: this.serial++ } as Message);
      },
      requestName: (n) => this.requestName(peer, n) === 1,
      close: () => this.drop(peer),
      idle: (n, ms) => {
        const p = this.peers.get(n);
        const conn = p?.conn;
        if (!p || !conn?.idle) return Promise.resolve();
        const idle = () => conn.idle!(ms);
        return p.out.then(idle, idle);
      },
      watches: (n, msg) => {
        const owner = (x: string) => this.owner(x);
        const args = (): Args => ({ types: splitSignature(msg.sig ?? ''), body: msg.body ?? [] });
        return !!this.peers.get(n)?.rules.some((r) => matches(r, { ...msg, sender: name, serial: 0 }, owner, args));
      },
    };
  }

  /** `peer` leaves: its names go, calls waiting for it are answered NoReply. */
  private drop(peer: Peer): void {
    if (peer.closed) return;
    peer.closed = true;
    this.queued -= peer.queued + peer.partial;
    peer.queued = peer.partial = 0;
    this.rules -= peer.rules.length;
    peer.conn?.close();
    const name = peer.name;
    if (!name) return;
    this.peers.delete(name);
    for (const n of peer.names) {
      this.owners.delete(n);
      this.ownerChanged(n, name, '');
    }
    for (const [key, callee] of this.calls) {
      const [caller, serial] = key.split(' ');
      if (caller === name) this.calls.delete(key);
      else if (callee === name) {
        this.calls.delete(key);
        const p = this.peers.get(caller);
        if (p) {
          p.waiting--;
          this.send(p, { type: ERROR, replySerial: Number(serial), dest: caller, error: ERR('NoReply'), sig: 's', body: [`${name} left the bus without replying`] });
        }
      }
    }
    this.ownerChanged(name, name, '');
    this.onGone?.(name);
  }

  /** Sends `bytes` to `peer` (a process's), within the bounds of what the bus holds for it (bound()). */
  private write(peer: Peer, bytes: Uint8Array): void {
    const conn = peer.conn!;
    const n = bytes.length;
    peer.queued += n;
    this.queued += n;
    if (!this.bound(peer)) return;
    peer.out = peer.out.then(
      () =>
        conn.send(bytes, []).then(() => {
          if (peer.closed) return;
          peer.queued -= n;
          this.queued -= n;
        }),
      () => {},
    );
    peer.out.catch(() => this.drop(peer));
  }

  /**
   * Whether `peer` stays open: one the bus holds more than LIMITS.queued for (not read, a message not at its end) is
   * closed; past LIMITS.allQueued of all connections, the one it holds the most for is.
   */
  private bound(peer: Peer): boolean {
    const held = (p: Peer): number => p.queued + p.partial;
    if (held(peer) > LIMITS.queued) {
      this.unread(peer, `has more than ${LIMITS.queued} bytes it did not read${peer.partial ? ' or finish' : ''}`);
      return false;
    }
    if (this.queued <= LIMITS.allQueued) return true;
    let most = peer;
    for (const p of this.peers.values()) if (held(p) > held(most)) most = p;
    this.unread(most, `has the most of the ${this.queued} bytes ${most.partial > most.queued ? 'held' : 'not read'} on the bus (at most ${LIMITS.allQueued})`);
    return most !== peer;
  }

  /** `peer` does not read what it is sent, or finish what it sends (`why`): it is closed, and what the bus held for it no longer counts. */
  private unread(peer: Peer, why: string): void {
    const what = peer.partial > peer.queued ? 'does not finish the message it sends' : 'does not read what it is sent';
    this.log(`bus: process ${peer.pid}${peer.name ? ` (${peer.name})` : ''} ${what} (it ${why}): its connection is closed`);
    this.drop(peer);
  }

  private deliver(peer: Peer, msg: Outgoing, bytes?: Uint8Array): void {
    if (peer.closed) return;
    if (peer.deliver) {
      const d = peer.deliver;
      const m = msg as Message;
      // Decoded here, where a malformed body closes the connection it came on.
      if (m.raw) readBody(m, peer.cap);
      queueMicrotask(() => !peer.closed && d(m));
    } else this.write(peer, bytes ?? encodeMessage(msg));
  }

  /** Sends `msg` from the bus itself. */
  private send(peer: Peer, msg: Omit<Outgoing, 'serial' | 'sender'>): void {
    const out = { ...msg, sender: DRIVER, serial: this.serial++ } as Outgoing;
    if (peer.deliver) out.body ??= [];
    this.deliver(peer, out);
  }

  private reply(peer: Peer, call: Message, sig: string, body: Value[]): void {
    if (call.flags & NO_REPLY_EXPECTED) return;
    this.send(peer, { type: RETURN, replySerial: call.serial, dest: peer.name!, sig, body });
  }

  private fail(peer: Peer, call: Message, name: string, text: string): void {
    if (call.type !== CALL || call.flags & NO_REPLY_EXPECTED) return;
    this.send(peer, { type: ERROR, replySerial: call.serial, dest: peer.name!, error: ERR(name), sig: 's', body: [text] });
  }

  private receive(peer: Peer, msg: Message): void {
    if (!peer.name) {
      // The first message is Hello, to the bus.
      if (msg.type !== CALL || msg.dest !== DRIVER || msg.member !== 'Hello' || (msg.iface !== undefined && msg.iface !== DRIVER)) throw new WireError('the first message is not Hello');
      peer.name = `:1.${this.next++}`;
      this.peers.set(peer.name, peer);
      this.reply(peer, msg, 's', [peer.name]);
      this.send(peer, { type: SIGNAL, path: DRIVER_PATH, iface: DRIVER, member: 'NameAcquired', dest: peer.name, sig: 's', body: [peer.name] });
      this.ownerChanged(peer.name, '', peer.name);
      return;
    }
    this.route(peer, msg);
  }

  /**
   * Routes `msg` from `from` (its sender set to `from`'s name). Its body is decoded only for the bus itself, a service
   * of the display's (`cap`: its bound on strings) or a match rule with argN keys: what is passed on to a process is
   * passed on as it came, unchecked (the process checks it, as with any peer's).
   */
  private route(from: Peer, msg: Message): void {
    msg.sender = from.name!;
    if (msg.dest === DRIVER) return this.driver(from, msg);
    if (msg.dest === undefined) {
      if (msg.type === SIGNAL) return this.broadcast(msg);
      return this.fail(from, msg, 'InvalidArgs', 'a method call on the bus needs a destination');
    }
    const name = this.owner(msg.dest);
    const to = name ? this.peers.get(name) : undefined;
    if (msg.type === RETURN || msg.type === ERROR) {
      // Replies only to calls made, by the connection called.
      const key = `${msg.dest} ${msg.replySerial}`;
      if (!to || this.calls.get(key) !== from.name) return;
      this.calls.delete(key);
      to.waiting--;
      return this.deliver(to, msg);
    }
    if (!to) return this.fail(from, msg, 'ServiceUnknown', `The name ${msg.dest} was not provided by any .service files`);
    if (msg.type === CALL && !(msg.flags & NO_REPLY_EXPECTED)) {
      if (from.waiting >= LIMITS.replies) return this.fail(from, msg, 'LimitsExceeded', `more than ${LIMITS.replies} calls wait for replies`);
      const key = `${from.name} ${msg.serial}`;
      // The same serial again while its call waits: the reply goes to the first one's.
      if (!this.calls.has(key)) {
        this.calls.set(key, to.name!);
        from.waiting++;
      }
    }
    this.deliver(to, msg);
  }

  /** A signal without a destination: to each connection with a rule it matches, encoded once. */
  private broadcast(msg: Outgoing): void {
    let bytes: Uint8Array | undefined;
    const owner = (n: string) => this.owner(n);
    let parsed: Args | undefined;
    const args = (): Args => (parsed ??= { types: splitSignature(msg.sig ?? ''), body: msg.body ?? [] });
    for (const peer of this.peers.values()) {
      if (!peer.rules.some((r) => matches(r, msg, owner, args))) continue;
      if (!peer.deliver) bytes ??= encodeMessage(msg);
      this.deliver(peer, msg, bytes);
    }
  }

  private ownerChanged(name: string, before: string, after: string): void {
    const body = [name, before, after];
    this.broadcast({ type: SIGNAL, sender: DRIVER, serial: this.serial++, path: DRIVER_PATH, iface: DRIVER, member: 'NameOwnerChanged', sig: 'sss', body, raw: encodeBody('sss', body) });
  }

  /** RequestName's answers: 1 the owner now, 3 another has it (no queue here), 4 the owner already. */
  private requestName(peer: Peer, name: string): number {
    const owner = this.owners.get(name);
    if (owner === peer.name) return 4;
    if (owner) return 3;
    this.owners.set(name, peer.name!);
    peer.names.add(name);
    this.send(peer, { type: SIGNAL, path: DRIVER_PATH, iface: DRIVER, member: 'NameAcquired', dest: peer.name!, sig: 's', body: [name] });
    this.ownerChanged(name, '', peer.name!);
    return 1;
  }

  /** The bus's own methods (org.freedesktop.DBus, at any path), answered; anything else to it but calls is dropped. */
  private driver(peer: Peer, msg: Message): void {
    if (msg.type !== CALL) return;
    const sig = msg.sig;
    const arg = msg.body[0];
    const takes = (want: string): boolean => {
      if (sig === want) return true;
      this.fail(peer, msg, 'InvalidArgs', `${msg.member} takes (${want}), not (${sig})`);
      return false;
    };
    const iface = msg.iface ?? DRIVER;
    switch (`${iface}.${msg.member}`) {
      case 'org.freedesktop.DBus.Hello':
        return this.fail(peer, msg, 'Failed', 'Already handled an Hello message');
      case 'org.freedesktop.DBus.AddMatch': {
        if (!takes('s')) return;
        if (peer.rules.length >= LIMITS.rules) return this.fail(peer, msg, 'LimitsExceeded', `more than ${LIMITS.rules} match rules`);
        if (this.rules >= LIMITS.allRules) return this.fail(peer, msg, 'LimitsExceeded', `more than ${LIMITS.allRules} match rules on the bus`);
        let rule: Rule;
        try {
          rule = parseRule(arg as string);
        } catch (err) {
          return this.fail(peer, msg, 'MatchRuleInvalid', (err as Error).message);
        }
        peer.rules.push(rule);
        this.rules++;
        this.reply(peer, msg, '', []);
        return this.onRule?.(peer.name!);
      }
      case 'org.freedesktop.DBus.RemoveMatch': {
        if (!takes('s')) return;
        let text: string;
        try {
          text = parseRule(arg as string).text;
        } catch (err) {
          return this.fail(peer, msg, 'MatchRuleInvalid', (err as Error).message);
        }
        const i = peer.rules.findIndex((r) => r.text === text);
        if (i < 0) return this.fail(peer, msg, 'MatchRuleNotFound', "The given match rule wasn't found and can't be removed");
        peer.rules.splice(i, 1);
        this.rules--;
        return this.reply(peer, msg, '', []);
      }
      case 'org.freedesktop.DBus.GetNameOwner': {
        if (!takes('s')) return;
        const owner = this.owner(arg as string);
        if (!owner) return this.fail(peer, msg, 'NameHasNoOwner', `Could not get owner of name '${arg}': no such name`);
        return this.reply(peer, msg, 's', [owner]);
      }
      case 'org.freedesktop.DBus.NameHasOwner':
        if (!takes('s')) return;
        return this.reply(peer, msg, 'b', [this.owner(arg as string) !== null]);
      case 'org.freedesktop.DBus.ListQueuedOwners': {
        if (!takes('s')) return;
        const owner = this.owner(arg as string);
        if (!owner) return this.fail(peer, msg, 'NameHasNoOwner', `Could not get owners of name '${arg}': no such name`);
        return this.reply(peer, msg, 'as', [[owner]]);
      }
      case 'org.freedesktop.DBus.RequestName': {
        if (!takes('su')) return;
        const name = arg as string;
        if (name.startsWith(':') || !isBusName(name)) return this.fail(peer, msg, 'InvalidArgs', `Cannot acquire a service named '${name}'`);
        if (RESERVED.has(name)) return this.fail(peer, msg, 'AccessDenied', `${name} is the box's own: no connection may own it`);
        if (!peer.names.has(name) && peer.names.size >= LIMITS.names) return this.fail(peer, msg, 'LimitsExceeded', `more than ${LIMITS.names} names`);
        return this.reply(peer, msg, 'u', [this.requestName(peer, name)]);
      }
      case 'org.freedesktop.DBus.ReleaseName': {
        if (!takes('s')) return;
        const name = arg as string;
        if (name.startsWith(':') || !isBusName(name)) return this.fail(peer, msg, 'InvalidArgs', `Cannot release a service named '${name}'`);
        const owner = this.owners.get(name);
        if (owner !== peer.name) return this.reply(peer, msg, 'u', [owner ? 3 : 2]);
        this.owners.delete(name);
        peer.names.delete(name);
        this.send(peer, { type: SIGNAL, path: DRIVER_PATH, iface: DRIVER, member: 'NameLost', dest: peer.name!, sig: 's', body: [name] });
        this.ownerChanged(name, peer.name!, '');
        return this.reply(peer, msg, 'u', [1]);
      }
      case 'org.freedesktop.DBus.ListNames':
        return this.reply(peer, msg, 'as', [[DRIVER, ...this.peers.keys(), ...this.owners.keys()]]);
      case 'org.freedesktop.DBus.ListActivatableNames':
        return this.reply(peer, msg, 'as', [[DRIVER]]);
      case 'org.freedesktop.DBus.StartServiceByName':
        if (!takes('su')) return;
        if (this.owner(arg as string)) return this.reply(peer, msg, 'u', [2]);
        return this.fail(peer, msg, 'ServiceUnknown', `The name ${arg} was not provided by any .service files`);
      case 'org.freedesktop.DBus.GetId':
        return this.reply(peer, msg, 's', [this.guid]);
      case 'org.freedesktop.DBus.GetConnectionUnixProcessID':
      case 'org.freedesktop.DBus.GetConnectionUnixUser':
      case 'org.freedesktop.DBus.GetConnectionCredentials': {
        if (!takes('s')) return;
        const owner = this.owner(arg as string);
        if (!owner) return this.fail(peer, msg, 'NameHasNoOwner', `Could not get the credentials of '${arg}': no such name`);
        const of = this.peers.get(owner);
        const pid = of?.pid ?? 0;
        const uid = of?.conn?.uid;
        if (msg.member === 'GetConnectionCredentials') {
          const creds: [string, { sig: string; value: number }][] = [];
          if (uid !== undefined) creds.push(['UnixUserID', { sig: 'u', value: uid }]);
          if (pid) creds.push(['ProcessID', { sig: 'u', value: pid }]);
          return this.reply(peer, msg, 'a{sv}', [new Map(creds)]);
        }
        if (msg.member === 'GetConnectionUnixUser') {
          if (uid === undefined) return this.fail(peer, msg, 'Failed', `${arg}'s user is not known`);
          return this.reply(peer, msg, 'u', [uid]);
        }
        if (!pid) return this.fail(peer, msg, 'UnixProcessIdUnknown', `${arg} is not a process's`);
        return this.reply(peer, msg, 'u', [pid]);
      }
      case 'org.freedesktop.DBus.ReloadConfig':
        return this.reply(peer, msg, '', []);
      case 'org.freedesktop.DBus.Peer.Ping':
        return this.reply(peer, msg, '', []);
      case 'org.freedesktop.DBus.Peer.GetMachineId':
        return this.reply(peer, msg, 's', [this.guid]);
      case 'org.freedesktop.DBus.Introspectable.Introspect':
        return this.reply(peer, msg, 's', [DRIVER_XML]);
      case 'org.freedesktop.DBus.Properties.Get':
      case 'org.freedesktop.DBus.Properties.GetAll': {
        const get = msg.member === 'Get';
        if (!takes(get ? 'ss' : 's')) return;
        if (arg !== DRIVER) return this.fail(peer, msg, 'UnknownInterface', `no interface ${arg}`);
        const none = { sig: 'as', value: [] };
        if (!get) return this.reply(peer, msg, 'a{sv}', [new Map([['Features', none], ['Interfaces', none]])]);
        if (msg.body[1] === 'Features' || msg.body[1] === 'Interfaces') return this.reply(peer, msg, 'v', [none]);
        return this.fail(peer, msg, 'UnknownProperty', `no property ${msg.body[1]}`);
      }
      default:
        return this.fail(peer, msg, 'UnknownMethod', `no method ${msg.member} of ${iface} on the bus`);
    }
  }
}

/** EXTERNAL's identity: a uid in decimal, its ASCII in hex. The box's processes are trusted alike: any is taken. */
function identity(hex: string): boolean {
  if (!/^([0-9a-fA-F]{2}){1,10}$/.test(hex)) return false;
  return /^\d+$/.test(hex.replace(/../g, (h) => String.fromCharCode(parseInt(h, 16))));
}

function indexOfCrLf(b: Uint8Array): number {
  for (let i = 0; i + 1 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10) return i;
  return -1;
}

const DRIVER_XML = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus">
    <method name="Hello"><arg direction="out" type="s"/></method>
    <method name="RequestName"><arg direction="in" type="s"/><arg direction="in" type="u"/><arg direction="out" type="u"/></method>
    <method name="ReleaseName"><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
    <method name="StartServiceByName"><arg direction="in" type="s"/><arg direction="in" type="u"/><arg direction="out" type="u"/></method>
    <method name="NameHasOwner"><arg direction="in" type="s"/><arg direction="out" type="b"/></method>
    <method name="ListNames"><arg direction="out" type="as"/></method>
    <method name="ListActivatableNames"><arg direction="out" type="as"/></method>
    <method name="AddMatch"><arg direction="in" type="s"/></method>
    <method name="RemoveMatch"><arg direction="in" type="s"/></method>
    <method name="GetNameOwner"><arg direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="ListQueuedOwners"><arg direction="in" type="s"/><arg direction="out" type="as"/></method>
    <method name="GetConnectionUnixUser"><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
    <method name="GetConnectionUnixProcessID"><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
    <method name="GetConnectionCredentials"><arg direction="in" type="s"/><arg direction="out" type="a{sv}"/></method>
    <method name="ReloadConfig"/>
    <method name="GetId"><arg direction="out" type="s"/></method>
    <signal name="NameOwnerChanged"><arg type="s"/><arg type="s"/><arg type="s"/></signal>
    <signal name="NameLost"><arg type="s"/></signal>
    <signal name="NameAcquired"><arg type="s"/></signal>
    <property name="Features" type="as" access="read"/>
    <property name="Interfaces" type="as" access="read"/>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get"><arg direction="in" type="s"/><arg direction="in" type="s"/><arg direction="out" type="v"/></method>
    <method name="GetAll"><arg direction="in" type="s"/><arg direction="out" type="a{sv}"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Introspectable"><method name="Introspect"><arg direction="out" type="s"/></method></interface>
  <interface name="org.freedesktop.DBus.Peer"><method name="Ping"/><method name="GetMachineId"><arg direction="out" type="s"/></method></interface>
</node>
`;
