// A minimal D-Bus session bus: SASL EXTERNAL, Hello, names, match rules and routing, enough for the file chooser
// portal's clients (libdbus through rfd, zbus, GDBus, sd-bus). It logs every message both ways. session-bus.mjs
// starts it.
//
// What it leaves out, on purpose: descriptor passing (NEGOTIATE_UNIX_FD is answered ERROR; Node.js cannot send or
// receive SCM_RIGHTS), the peer's credentials (Node.js cannot read SO_PEERCRED, so EXTERNAL takes the identity the
// client claims), activation, eavesdropping, policy and limits beyond the message size.
import net from 'node:net';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CALL, RETURN, ERROR, SIGNAL, NO_REPLY_EXPECTED, TYPE_NAMES, decodeMessage, describe, encodeMessage, messageLength } from './wire.mjs';

const DRIVER = 'org.freedesktop.DBus';
const DRIVER_PATH = '/org/freedesktop/DBus';
const ERR = (name) => `org.freedesktop.DBus.Error.${name}`;

/** Parses a match rule (`type='signal',sender='a.b',arg0='x'`) into a Map. Throws on a malformed rule. */
export function parseRule(text) {
  const rule = new Map();
  let i = 0;
  while (i < text.length) {
    const eq = text.indexOf('=', i);
    if (eq < 0) throw new Error(`no value in ${text}`);
    const key = text.slice(i, eq).trim();
    let value = '';
    let j = eq + 1;
    let quoted = false;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "'") quoted = !quoted;
      else if (!quoted && c === '\\' && text[j + 1] === "'") (value += "'"), j++;
      else if (!quoted && c === ',') break;
      else value += c;
    }
    if (quoted) throw new Error(`unclosed quote in ${text}`);
    if (!/^(type|sender|interface|member|path|path_namespace|destination|eavesdrop|arg\d+(path|namespace)?)$/.test(key)) throw new Error(`unknown key ${key}`);
    rule.set(key, value);
    i = j + 1;
  }
  return rule;
}

export class Bus {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.guid = randomBytes(16).toString('hex');
    this.next = 1;
    this.peers = new Map(); // unique name -> peer
    this.owners = new Map(); // well-known name -> unique name (no queueing: a taken name is refused)
    this.serial = 1;
    this.started = performance.now();
  }

  time() {
    return `${(performance.now() - this.started).toFixed(1).padStart(8)} ms`;
  }

  /** Listens on a Unix socket at `file`; resolves with the server once it listens. */
  listen(file) {
    try {
      fs.unlinkSync(file);
    } catch {}
    const server = net.createServer((socket) => this.accept(socket));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, () => resolve(server));
    });
  }

  /** A connection made inside this process (the fake portal): it gets messages through `deliver`. */
  connectInternal(deliver) {
    const peer = { name: `:1.${this.next++}`, rules: [], names: new Set(), deliver, internal: true };
    this.peers.set(peer.name, peer);
    this.broadcastOwner(peer.name, '', peer.name);
    return { name: peer.name, send: (msg) => this.route(peer, { ...msg, serial: msg.serial ?? this.serial++ }), requestName: (n) => this.requestName(peer, n), releaseName: (n) => this.releaseName(peer, n) };
  }

  accept(socket) {
    const peer = { name: null, rules: [], names: new Set(), socket, label: `#${this.next}`, deliver: (msg) => socket.write(encodeMessage(msg)) };
    let buf = Buffer.alloc(0);
    let authed = false;
    let sawNul = false;
    const sasl = (line) => {
      this.log(`${this.time()} sasl ${peer.label} C: ${line}`);
      const reply = (text) => {
        this.log(`${this.time()} sasl ${peer.label} S: ${text}`);
        socket.write(`${text}\r\n`);
      };
      const [cmd, mech, data] = line.split(' ');
      if (cmd === 'AUTH' && mech === 'EXTERNAL' && data !== undefined) reply(`OK ${this.guid}`);
      else if (cmd === 'AUTH' && mech === 'EXTERNAL') peer.wantData = true, reply('DATA');
      else if (cmd === 'DATA' && peer.wantData) peer.wantData = false, reply(`OK ${this.guid}`);
      else if (cmd === 'AUTH') reply('REJECTED EXTERNAL');
      else if (cmd === 'NEGOTIATE_UNIX_FD') reply('ERROR descriptor passing is not supported');
      else if (cmd === 'CANCEL') reply('REJECTED EXTERNAL');
      else if (cmd === 'BEGIN') return true;
      else reply('ERROR unknown command');
      return false;
    };
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        while (!authed) {
          if (!sawNul) {
            if (!buf.length) return;
            if (buf[0] !== 0) throw new Error('the first byte is not NUL');
            sawNul = true;
            buf = buf.subarray(1);
          }
          const end = buf.indexOf('\r\n');
          if (end < 0) {
            if (buf.length > 16384) throw new Error('SASL line too long');
            return;
          }
          const line = buf.subarray(0, end).toString('latin1');
          buf = buf.subarray(end + 2);
          authed = sasl(line);
        }
        for (;;) {
          const n = messageLength(buf);
          if (!n || buf.length < n) return;
          const msg = decodeMessage(buf.subarray(0, n));
          buf = buf.subarray(n);
          this.receive(peer, msg);
        }
      } catch (err) {
        this.log(`${this.time()} drop ${peer.name ?? peer.label}: ${err.message}`);
        socket.destroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => this.disconnect(peer));
  }

  disconnect(peer) {
    this.log(`${this.time()} gone ${peer.name ?? peer.label}`);
    if (!peer.name) return;
    for (const name of peer.names) {
      this.owners.delete(name);
      this.broadcastOwner(name, peer.name, '');
    }
    this.peers.delete(peer.name);
    this.broadcastOwner(peer.name, peer.name, '');
    this.onGone?.(peer.name);
  }

  receive(peer, msg) {
    this.log(`${this.time()} recv ${peer.name ?? peer.label} ${describe(msg)}`);
    if (!peer.name) {
      if (msg.type === CALL && msg.dest === DRIVER && msg.member === 'Hello') {
        peer.name = `:1.${this.next++}`;
        this.peers.set(peer.name, peer);
        this.reply(peer, msg, 's', [peer.name]);
        this.send(peer, { type: SIGNAL, path: DRIVER_PATH, iface: DRIVER, member: 'NameAcquired', dest: peer.name, sig: 's', body: [peer.name] });
        this.broadcastOwner(peer.name, '', peer.name);
      } else {
        this.log(`${this.time()} drop ${peer.label}: the first message must be Hello`);
        peer.socket.destroy();
      }
      return;
    }
    this.route(peer, msg);
  }

  /** Sends `msg` from the bus itself to `peer`. */
  send(peer, msg) {
    const out = { sender: DRIVER, serial: this.serial++, ...msg };
    this.deliver(peer, out);
  }

  deliver(peer, msg) {
    this.log(`${this.time()} send ${peer.name} ${describe(msg)}`);
    if (peer.internal) queueMicrotask(() => peer.deliver(msg));
    else peer.deliver(msg);
  }

  reply(peer, call, sig, body) {
    if (call.flags & NO_REPLY_EXPECTED) return;
    this.send(peer, { type: RETURN, replySerial: call.serial, dest: peer.name, sig, body });
  }

  fail(peer, call, name, text) {
    if (call.type !== CALL || call.flags & NO_REPLY_EXPECTED) return;
    this.send(peer, { type: ERROR, replySerial: call.serial, dest: peer.name, error: ERR(name), sig: 's', body: [text] });
  }

  owner(name) {
    if (name === DRIVER) return DRIVER;
    return name.startsWith(':') ? (this.peers.has(name) ? name : null) : (this.owners.get(name) ?? null);
  }

  route(from, msg) {
    msg = { ...msg, sender: from.name };
    if (msg.dest === DRIVER) return this.driver(from, msg);
    if (msg.dest) {
      const to = this.peers.get(this.owner(msg.dest));
      if (!to) return this.fail(from, msg, 'ServiceUnknown', `The name ${msg.dest} was not provided by any .service files`);
      return this.deliver(to, msg);
    }
    if (msg.type !== SIGNAL) return this.fail(from, msg, 'InvalidArgs', 'a message other than a signal needs a destination');
    for (const peer of this.peers.values()) if (peer.rules.some((r) => this.matches(r, msg))) this.deliver(peer, msg);
  }

  matches(rule, msg) {
    for (const [key, want] of rule) {
      let ok;
      if (key === 'type') ok = TYPE_NAMES[msg.type] === want;
      else if (key === 'sender') ok = msg.sender === (want.startsWith(':') ? want : this.owner(want));
      else if (key === 'interface') ok = msg.iface === want;
      else if (key === 'member') ok = msg.member === want;
      else if (key === 'path') ok = msg.path === want;
      else if (key === 'destination') ok = msg.dest === want;
      else if (key === 'path_namespace') ok = want === '/' || msg.path === want || msg.path?.startsWith(`${want}/`);
      else if (key === 'eavesdrop') ok = true;
      else {
        const [, n, kind] = /^arg(\d+)(path|namespace)?$/.exec(key);
        const arg = msg.body?.[Number(n)];
        if (typeof arg !== 'string') ok = false;
        else if (kind === 'path') ok = arg === want || (want.endsWith('/') && arg.startsWith(want)) || (arg.endsWith('/') && want.startsWith(arg));
        else if (kind === 'namespace') ok = arg === want || arg.startsWith(`${want}.`);
        else ok = arg === want;
      }
      if (!ok) return false;
    }
    return true;
  }

  broadcastOwner(name, before, after) {
    const msg = { type: SIGNAL, sender: DRIVER, serial: this.serial++, path: DRIVER_PATH, iface: DRIVER, member: 'NameOwnerChanged', sig: 'sss', body: [name, before, after] };
    for (const peer of this.peers.values()) if (peer.rules.some((r) => this.matches(r, msg))) this.deliver(peer, msg);
  }

  requestName(peer, name) {
    const owner = this.owners.get(name);
    if (owner === peer.name) return 4; // already the owner
    if (owner) return 3; // exists; no queue here
    this.owners.set(name, peer.name);
    peer.names.add(name);
    this.send(peer, { type: SIGNAL, path: DRIVER_PATH, iface: DRIVER, member: 'NameAcquired', dest: peer.name, sig: 's', body: [name] });
    this.broadcastOwner(name, '', peer.name);
    return 1; // primary owner
  }

  releaseName(peer, name) {
    if (this.owners.get(name) !== peer.name) return this.owners.has(name) ? 3 : 2; // not the owner, no such name
    this.owners.delete(name);
    peer.names.delete(name);
    this.broadcastOwner(name, peer.name, '');
    return 1; // released
  }

  driver(peer, msg) {
    if (msg.type !== CALL) return;
    const arg = msg.body?.[0];
    const iface = msg.iface ?? DRIVER;
    const call = `${iface}.${msg.member}`;
    switch (call) {
      case 'org.freedesktop.DBus.Hello':
        return this.fail(peer, msg, 'Failed', 'Already handled an Hello message');
      case 'org.freedesktop.DBus.AddMatch':
        try {
          peer.rules.push(parseRule(arg));
        } catch (err) {
          return this.fail(peer, msg, 'MatchRuleInvalid', err.message);
        }
        return this.reply(peer, msg, '', []);
      case 'org.freedesktop.DBus.RemoveMatch': {
        const text = [...parseRule(arg)].join();
        const i = peer.rules.findIndex((r) => [...r].join() === text);
        if (i < 0) return this.fail(peer, msg, 'MatchRuleNotFound', 'The given match rule wasn\'t found and can\'t be removed');
        peer.rules.splice(i, 1);
        return this.reply(peer, msg, '', []);
      }
      case 'org.freedesktop.DBus.GetNameOwner': {
        const owner = this.owner(arg);
        if (!owner) return this.fail(peer, msg, 'NameHasNoOwner', `Could not get owner of name '${arg}': no such name`);
        return this.reply(peer, msg, 's', [owner]);
      }
      case 'org.freedesktop.DBus.NameHasOwner':
        return this.reply(peer, msg, 'b', [!!this.owner(arg)]);
      case 'org.freedesktop.DBus.RequestName':
        return this.reply(peer, msg, 'u', [this.requestName(peer, arg)]);
      case 'org.freedesktop.DBus.ReleaseName':
        return this.reply(peer, msg, 'u', [this.releaseName(peer, arg)]);
      case 'org.freedesktop.DBus.ListNames':
        return this.reply(peer, msg, 'as', [[DRIVER, ...this.peers.keys(), ...this.owners.keys()]]);
      case 'org.freedesktop.DBus.ListActivatableNames':
        return this.reply(peer, msg, 'as', [[DRIVER]]);
      case 'org.freedesktop.DBus.StartServiceByName':
        if (this.owner(arg)) return this.reply(peer, msg, 'u', [2]); // already running
        return this.fail(peer, msg, 'ServiceUnknown', `The name ${arg} was not provided by any .service files`);
      case 'org.freedesktop.DBus.GetId':
        return this.reply(peer, msg, 's', [this.guid]);
      case 'org.freedesktop.DBus.GetConnectionUnixUser':
      case 'org.freedesktop.DBus.GetConnectionUnixProcessID':
      case 'org.freedesktop.DBus.GetConnectionCredentials':
        if (!this.owner(arg)) return this.fail(peer, msg, 'NameHasNoOwner', `no such name ${arg}`);
        // Node.js cannot read SO_PEERCRED; a bus in the kernel would answer from the socket.
        return this.fail(peer, msg, 'UnixProcessIdUnknown', 'the credentials of the connection are not known');
      case 'org.freedesktop.DBus.Peer.Ping':
        return this.reply(peer, msg, '', []);
      case 'org.freedesktop.DBus.Peer.GetMachineId':
        return this.reply(peer, msg, 's', [this.guid]);
      case 'org.freedesktop.DBus.Introspectable.Introspect':
        return this.reply(peer, msg, 's', [DRIVER_XML]);
      case 'org.freedesktop.DBus.Properties.Get':
      case 'org.freedesktop.DBus.Properties.GetAll':
        if (msg.body?.[0] !== DRIVER) return this.fail(peer, msg, 'UnknownInterface', `no interface ${msg.body?.[0]}`);
        if (call.endsWith('GetAll')) return this.reply(peer, msg, 'a{sv}', [new Map([['Features', { sig: 'as', value: [] }], ['Interfaces', { sig: 'as', value: [] }]])]);
        if (msg.body[1] === 'Features' || msg.body[1] === 'Interfaces') return this.reply(peer, msg, 'v', [{ sig: 'as', value: [] }]);
        return this.fail(peer, msg, 'UnknownProperty', `no property ${msg.body[1]}`);
      default:
        return this.fail(peer, msg, 'UnknownMethod', `no method ${call} on the bus`);
    }
  }
}

const DRIVER_XML = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus">
    <method name="Hello"><arg direction="out" type="s"/></method>
    <method name="RequestName"><arg direction="in" type="s"/><arg direction="in" type="u"/><arg direction="out" type="u"/></method>
    <method name="ReleaseName"><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
    <method name="AddMatch"><arg direction="in" type="s"/></method>
    <method name="RemoveMatch"><arg direction="in" type="s"/></method>
    <method name="GetNameOwner"><arg direction="in" type="s"/><arg direction="out" type="s"/></method>
    <method name="NameHasOwner"><arg direction="in" type="s"/><arg direction="out" type="b"/></method>
    <method name="ListNames"><arg direction="out" type="as"/></method>
    <method name="GetId"><arg direction="out" type="s"/></method>
    <signal name="NameOwnerChanged"><arg type="s"/><arg type="s"/><arg type="s"/></signal>
    <signal name="NameAcquired"><arg type="s"/></signal>
  </interface>
  <interface name="org.freedesktop.DBus.Introspectable"><method name="Introspect"><arg direction="out" type="s"/></method></interface>
  <interface name="org.freedesktop.DBus.Peer"><method name="Ping"/><method name="GetMachineId"><arg direction="out" type="s"/></method></interface>
</node>
`;
