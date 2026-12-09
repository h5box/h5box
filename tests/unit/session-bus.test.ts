// The box's session bus and its file chooser portal (src/display/dbus-wire.ts, bus.ts, portal.ts; docs/display.md
// 会话总线与 portal) with connections of the test's own (dbus-peer.ts): the wire format in both byte orders with every
// type, its alignment, bounds and malformed input; match rules; the openings of SASL that client libraries use; names
// gained and lost; each of the bus's methods; replies only to calls made, NoReply when the callee goes; the bounds that
// close a connection alone; the portal's requests, answers, Close, the page going and no one to ask.
// Clients that are not ours: tests/integration/session-bus.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Bus, Bytes, LIMITS, matches, parseRule } from '../../src/display/bus.ts';
import { CALL, decodeBody, decodeMessage, encodeBody, encodeMessage, ERROR, messageLength, RETURN, SIGNAL, splitSignature, WireError, type Message, type Value } from '../../src/display/dbus-wire.ts';
import type { PickAnswer, PickOptions } from '../../src/display/pick.ts';
import { fileUri } from '../../src/display/home.ts';
import { FILE_ASK_LIMITS, FilePortal, LOOK_WAIT_MS, PORTAL, PORTAL_LIMITS, PORTAL_PATH, RULE_WAIT_MS, type Chooser, type FileAskEvent } from '../../src/display/portal.ts';
import { Peer, until } from './dbus-peer.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** A bus with a log, and a client said Hello. */
async function setup(pid = 7): Promise<{ bus: Bus; logs: string[]; c: Peer }> {
  const logs: string[] = [];
  const bus = new Bus((m) => logs.push(m));
  const c = await join(bus, pid);
  return { bus, logs, c };
}

async function join(bus: Bus, pid = 8): Promise<Peer> {
  const c = new Peer(pid);
  void bus.serve(c);
  await c.hello();
  return c;
}

describe('session bus: the wire format (dbus-wire.ts)', () => {
  const sample: [string, Value][] = [
    ['y', 200],
    ['b', true],
    ['n', -2],
    ['q', 65535],
    ['i', -70000],
    ['u', 4000000000],
    ['x', -(1n << 40n)],
    ['t', 1n << 63n],
    ['d', 1.5],
    ['s', 'ä b'],
    ['o', '/a/b_1'],
    ['g', 'a{sv}(ii)'],
    ['v', { sig: 'as', value: ['x'] }],
    ['ay', new Uint8Array([1, 2, 3])],
    ['a(sa(us))', [['Text', [[0, '*.txt'], [1, 'text/plain']]]]],
    ['a{sv}', new Map<Value, Value>([['k', { sig: 'u', value: 1 }], ['l', { sig: '(yd)', value: [1, 2.5] }]])],
    ['(yx)', [1, 5n]],
  ];

  it('every type, both byte orders, each value at its alignment after a byte', () => {
    for (const little of [true, false]) {
      for (const [sig, value] of sample) {
        const bytes = encodeBody(`y${sig}`, [7, value], little);
        assert.deepEqual(decodeBody(`y${sig}`, bytes, little), [7, value], `${sig} ${little ? 'little' : 'big'}`);
      }
    }
    // Alignment: a u after a y starts at 4, a t at 8, a struct at 8; the padding counts from the message's start.
    assert.deepEqual([...encodeBody('yu', [1, 2])], [1, 0, 0, 0, 2, 0, 0, 0]);
    assert.deepEqual([...encodeBody('y(y)', [1, [2]])], [1, 0, 0, 0, 0, 0, 0, 0, 2]);
    assert.deepEqual([...encodeBody('yu', [1, 2], false)], [1, 0, 0, 0, 0, 0, 0, 2]);
    // An empty array of 8-aligned elements: its padding is there, not counted in the length.
    assert.deepEqual([...encodeBody('at', [[]])], [0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('a whole message: both byte orders, its header fields, a body passed on unchanged', () => {
    for (const little of [true, false]) {
      const bytes = encodeMessage({ type: SIGNAL, serial: 9, path: '/p', iface: 'a.b', member: 'M', sig: 'sv', body: ['x', { sig: 'i', value: 3 }], little });
      assert.equal(messageLength(bytes.subarray(0, 16), 1 << 20), bytes.length);
      const m = decodeMessage(bytes)!;
      assert.deepEqual([m.type, m.serial, m.path, m.iface, m.member, m.sig, m.body, m.little], [SIGNAL, 9, '/p', 'a.b', 'M', 'sv', ['x', { sig: 'i', value: 3 }], little]);
      // Passed on with a sender: the header changes, the body's bytes are the same.
      const again = decodeMessage(encodeMessage({ ...m, sender: ':1.4' }))!;
      assert.deepEqual([again.sender, again.body], [':1.4', m.body]);
    }
  });

  it('signatures: what the specification allows, nothing else', () => {
    assert.deepEqual(splitSignature('sa{sv}(ii)v'), ['s', 'a{sv}', '(ii)', 'v']);
    for (const bad of ['a', '(', '()', '(i', '{sv}', 'a{vs}', 'a{s}', 'a{sss}', 'z', `${'a'.repeat(33)}i`, `${'('.repeat(33)}i${')'.repeat(33)}`, 's'.repeat(256)]) {
      assert.throws(() => splitSignature(bad), WireError, bad);
    }
    assert.doesNotThrow(() => splitSignature(`${'a'.repeat(32)}i`));
  });

  it('malformed bodies are WireErrors', () => {
    const bad: [string, number[], string][] = [
      ['b', [2, 0, 0, 0], 'a boolean of 2'],
      ['s', [1, 0, 0, 0, 0x41, 1], 'a string not ended by NUL'],
      ['s', [1, 0, 0, 0, 0, 0], 'NUL in it'],
      ['s', [1, 0, 0, 0, 0xff, 0], 'not UTF-8'],
      ['o', [2, 0, 0, 0, 0x61, 0x62, 0], 'an object path'],
      ['g', [1, 0x7a, 0], 'signature'],
      ['v', [2, 0x69, 0x69, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'a variant of'],
      ['yu', [1, 9, 0, 0, 2, 0, 0, 0], 'padding that is not zero'],
      ['u', [1, 0], 'ends inside a value'],
      ['ai', [8, 0, 0, 0, 1, 0, 0, 0], 'ends inside a value'],
      ['ai', [2, 0, 0, 0, 1, 0, 0, 0], "ends inside an element"],
      ['ai', [0, 0, 0, 5, 0], 'an array of'],
      ['h', [0, 0, 0, 0], 'a descriptor'],
      ['y', [1, 2], 'bytes left'],
    ];
    for (const [sig, bytes, what] of bad) assert.throws(() => decodeBody(sig, new Uint8Array(bytes)), (e: Error) => e instanceof WireError && e.message.includes(what), `${sig} ${what}`);
    // Variants within variants, past 64.
    let v: Value = { sig: 'i', value: 1 };
    for (let i = 0; i < 70; i++) v = { sig: 'v', value: v };
    assert.throws(() => decodeBody('v', encodeBody('v', [v])), /variants nested too deep/);
  });

  it('malformed headers are WireErrors; a type not known is ignored', () => {
    const ok = { type: CALL, serial: 1, path: '/', member: 'M', dest: 'a.b' };
    const header = (patch: (b: Uint8Array) => void, msg: object = ok): Uint8Array => {
      const b = encodeMessage(msg as never);
      patch(b);
      return b;
    };
    assert.throws(() => messageLength(header((b) => (b[0] = 0x58)).subarray(0, 16), 1 << 20), /byte order/);
    assert.throws(() => messageLength(encodeMessage({ ...ok, sig: 'ay', body: [new Uint8Array(2000)] }).subarray(0, 16), 1024), /a message of/);
    assert.throws(() => decodeMessage(header((b) => (b[3] = 2))), /protocol version/);
    assert.throws(() => decodeMessage(header((b) => b.fill(0, 8, 12))), /serial of 0/);
    for (const [msg, what] of [
      [{ type: CALL, serial: 1, member: 'M' }, 'without its path'],
      [{ type: SIGNAL, serial: 1, path: '/', member: 'M' }, 'without its path, interface'],
      [{ type: ERROR, serial: 1, replySerial: 1 }, 'without its name'],
      [{ type: RETURN, serial: 1 }, 'without its reply serial'],
      [{ ...ok, iface: 'nodot' }, 'an interface'],
      [{ ...ok, member: '1x' }, 'a member'],
      [{ ...ok, dest: 'a..b' }, 'a destination'],
      [{ ...ok, fds: 1 }, 'descriptors'],
    ] as [object, string][]) {
      assert.throws(() => decodeMessage(encodeMessage(msg as never)), (e: Error) => e instanceof WireError && e.message.includes(what), what);
    }
    assert.equal(decodeMessage(encodeMessage({ ...ok, type: 9 } as never)), null);
  });
});

describe('session bus: match rules', () => {
  const sig = (m: Partial<Message>): Message => ({ type: SIGNAL, flags: 0, serial: 1, sig: '', raw: new Uint8Array(0), little: true, body: [], ...m }) as Message;
  const owner = (n: string): string | null => (n === 'org.x' ? ':1.5' : null);

  it('each key matches', () => {
    const m = sig({ sender: ':1.5', iface: 'a.b', member: 'M', path: '/a/b', dest: ':1.9', sig: 'sos', body: ['org.x.y', '/p/q', 'z'] });
    for (const [rule, yes] of [
      ["type='signal'", true],
      ["type='method_call'", false],
      ["sender='org.x'", true],
      ["sender=':1.5'", true],
      ["sender=':1.6'", false],
      ["interface='a.b',member='M'", true],
      ["member='N'", false],
      ["path='/a/b'", true],
      ["path_namespace='/a'", true],
      ["path_namespace='/'", true],
      ["path_namespace='/a/bc'", false],
      ["destination=':1.9'", true],
      ["arg0='org.x.y'", true],
      ["arg0namespace='org.x'", true],
      ["arg0namespace='org.xy'", false],
      ["arg1path='/p/'", true],
      ["arg1path='/p/q'", true],
      ["arg1='/p/q'", false],
      ["arg2='z',eavesdrop='true'", true],
      ["arg3='z'", false],
    ] as [string, boolean][]) {
      let asked = 0;
      const args = () => (asked++, { types: splitSignature(m.sig), body: m.body });
      const r = parseRule(rule);
      assert.equal(matches(r, m, owner, args), yes, rule);
      // The arguments only for a rule with argN keys, and once however many it has.
      assert.equal(asked, r.args.length ? 1 : 0, rule);
    }
  });

  it('quoting, and what is refused', () => {
    assert.equal(parseRule("arg0='it'\\''s'").args[0].value, "it's");
    assert.equal(parseRule(Array.from({ length: LIMITS.ruleArgs }, (_, i) => `arg${i}='x'`).join(',')).args.length, 8);
    assert.equal(parseRule("member='M',type='signal'").text, parseRule("type='signal',member='M'").text);
    for (const bad of ["type='x'", "foo='1'", "arg64='x'", "arg1namespace='a'", "member='M',member='N'", "path='/a',path_namespace='/b'", "interface='x'", "path='a'", "sender='a'", "member='unclosed", 'member', `member='${'M'.repeat(LIMITS.ruleText)}'`, Array.from({ length: LIMITS.ruleArgs + 1 }, (_, i) => `arg${i}='x'`).join(',')]) {
      assert.throws(() => parseRule(bad), WireError, bad);
    }
  });
});

describe('session bus: connections (bus.ts)', () => {
  it('SASL: the openings of libdbus, zbus (pipelined), GDBus and sd-bus; NEGOTIATE_UNIX_FD is refused', async () => {
    const bus = new Bus();
    const hello = (c: Peer): Uint8Array => c.encode({ type: CALL, dest: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'Hello' });
    // libdbus: one line at a time.
    const lib = new Peer();
    void bus.serve(lib);
    lib.write('\0AUTH EXTERNAL 30\r\n');
    await until(() => lib.lines.length === 1, 'OK');
    assert.match(lib.lines[0], new RegExp(`^OK ${bus.guid}$`));
    lib.write('NEGOTIATE_UNIX_FD\r\n');
    await until(() => lib.lines.length === 2, 'ERROR');
    assert.match(lib.lines[1], /^ERROR/);
    lib.write('BEGIN\r\n');
    lib.write(hello(lib));
    await until(() => lib.messages.length >= 2, 'Hello and NameAcquired');
    // zbus: everything up to Hello in one write.
    const z = new Peer();
    void bus.serve(z);
    const head = Uint8Array.from('\0AUTH EXTERNAL 30\r\nNEGOTIATE_UNIX_FD\r\nBEGIN\r\n', (c) => c.charCodeAt(0));
    const h = hello(z);
    const both = new Uint8Array(head.length + h.length);
    both.set(head);
    both.set(h, head.length);
    z.write(both);
    await until(() => z.messages.find((m) => m.type === RETURN), 'zbus Hello');
    // GDBus: a bare AUTH, then EXTERNAL without data, then DATA; sd-bus: EXTERNAL without data, DATA with none.
    const g = new Peer();
    void bus.serve(g);
    g.write('\0AUTH\r\n');
    await until(() => g.lines.length === 1, 'REJECTED');
    assert.equal(g.lines[0], 'REJECTED EXTERNAL');
    g.write('AUTH EXTERNAL\r\n');
    await until(() => g.lines.length === 2, 'DATA');
    assert.equal(g.lines[1], 'DATA');
    g.write('DATA\r\n');
    await until(() => g.lines.length === 3, 'OK');
    assert.match(g.lines[2], /^OK /);
    const sd = new Peer();
    void bus.serve(sd);
    sd.write('\0AUTH EXTERNAL\r\nDATA \r\nBEGIN\r\n');
    sd.write(hello(sd));
    await until(() => sd.messages.find((m) => m.type === RETURN), 'sd-bus Hello');
    // What else a client may say: refused, the connection stays.
    const o = new Peer();
    void bus.serve(o);
    o.write('\0BEGIN\r\nDATA 30\r\nAUTH ANONYMOUS\r\nAUTH EXTERNAL 7a\r\nAUTH EXTERNAL\r\nDATA 7a\r\nFOO\r\nAUTH EXTERNAL 30\r\nCANCEL\r\n');
    await until(() => o.lines.length === 9, 'nine replies');
    assert.deepEqual(o.lines.map((l) => l.split(' ')[0]), ['ERROR', 'ERROR', 'REJECTED', 'REJECTED', 'DATA', 'REJECTED', 'ERROR', 'OK', 'REJECTED']);
    assert.equal(o.closed, false);
  });

  it('closes a connection that breaks SASL or the protocol, alone: others go on', async () => {
    const { bus, logs, c } = await setup();
    const cases: [string, (p: Peer) => void, RegExp][] = [
      ['no NUL first', (p) => p.write('AUTH EXTERNAL 30\r\n'), /first byte is not NUL/],
      ['a long line', (p) => p.write(`\0${'A'.repeat(LIMITS.saslLine + 1)}`), /SASL line too long/],
      ['not ASCII', (p) => p.write('\0AUTH \xff\r\n'), /not ASCII/],
      ['too many commands', (p) => p.write(`\0${'FOO\r\n'.repeat(LIMITS.saslCommands + 1)}`), /more than \d+ SASL commands/],
      ['no Hello first', (p) => {
        p.write('\0AUTH EXTERNAL 30\r\nBEGIN\r\n');
        p.write(p.encode({ type: CALL, dest: 'org.freedesktop.DBus', path: '/', member: 'GetId' }));
      }, /first message is not Hello/],
      ['a malformed message', async (p) => {
        await p.hello();
        const b = p.encode({ type: CALL, dest: 'org.freedesktop.DBus', path: '/', member: 'GetId', sig: 'b', body: [true] });
        b[b.length - 4] = 3;
        p.write(b);
      }, /a boolean of 3/],
      ['a message too long', async (p) => {
        await p.hello();
        p.write(p.encode({ type: CALL, dest: 'a.b', path: '/', member: 'M', sig: 'ay', body: [new Uint8Array(LIMITS.message)] }).subarray(0, 64));
      }, /a message of/],
      ['descriptors', async (p) => {
        await p.hello();
        p.write(new Uint8Array(1), [3]);
      }, /descriptors/],
    ];
    for (const [what, act, log] of cases) {
      const p = new Peer(9);
      void bus.serve(p);
      await act(p);
      await until(() => p.closed, `${what}: closed`);
      assert.match(logs.at(-1)!, log, what);
      assert.match(logs.at(-1)!, /^bus: process 9.*its connection is closed$/);
    }
    assert.equal((await c.bus('GetId')).body[0], bus.guid);
  });

  it('names: Hello, RequestName and ReleaseName, NameOwnerChanged, a connection gone; reserved names; ListNames', async () => {
    const { bus, c } = await setup();
    const d = await join(bus);
    await c.bus('AddMatch', 's', ["type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged'"]);
    assert.deepEqual((await c.bus('RequestName', 'su', ['org.x.Y', 4])).body, [1]);
    await c.signal((m) => m.member === 'NameAcquired' && m.body[0] === 'org.x.Y', 'NameAcquired');
    await c.signal((m) => m.member === 'NameOwnerChanged' && m.body[0] === 'org.x.Y', 'NameOwnerChanged');
    assert.deepEqual((await c.bus('RequestName', 'su', ['org.x.Y', 0])).body, [4]);
    assert.deepEqual((await d.bus('RequestName', 'su', ['org.x.Y', 2])).body, [3]);
    assert.deepEqual((await d.bus('GetNameOwner', 's', ['org.x.Y'])).body, [c.name]);
    assert.deepEqual((await d.bus('NameHasOwner', 's', ['org.x.Y'])).body, [true]);
    assert.deepEqual((await d.bus('ListQueuedOwners', 's', ['org.x.Y'])).body, [[c.name]]);
    assert.deepEqual((await d.bus('ReleaseName', 's', ['org.x.Y'])).body, [3]);
    assert.deepEqual((await d.bus('ReleaseName', 's', ['org.x.Z'])).body, [2]);
    assert.deepEqual(((await c.bus('ListNames')).body[0] as string[]).sort(), ['org.freedesktop.DBus', c.name, d.name, 'org.x.Y'].sort());
    assert.deepEqual((await c.bus('ReleaseName', 's', ['org.x.Y'])).body, [1]);
    await c.signal((m) => m.member === 'NameLost' && m.body[0] === 'org.x.Y', 'NameLost');
    assert.equal((await d.bus('GetNameOwner', 's', ['org.x.Y'])).error, 'org.freedesktop.DBus.Error.NameHasNoOwner');
    // Names that are none to take.
    for (const [name, error] of [[':1.9', 'InvalidArgs'], ['nodot', 'InvalidArgs'], ['org.freedesktop.DBus', 'AccessDenied'], [PORTAL, 'AccessDenied']]) {
      assert.equal((await d.bus('RequestName', 'su', [name, 0])).error, `org.freedesktop.DBus.Error.${error}`, name);
    }
    // A name, then the connection goes: the name goes with it, and everyone watching hears both.
    await d.bus('RequestName', 'su', ['org.x.D', 0]);
    d.hangUp();
    await c.signal((m) => m.member === 'NameOwnerChanged' && m.body[0] === 'org.x.D' && m.body[2] === '', 'org.x.D gone');
    await c.signal((m) => m.member === 'NameOwnerChanged' && m.body[0] === d.name && m.body[2] === '', `${d.name} gone`);
    assert.deepEqual((await c.bus('NameHasOwner', 's', ['org.x.D'])).body, [false]);
  });

  it("answers each of the bus's methods (and an error for one it has not, or the wrong arguments)", async () => {
    const { bus, c } = await setup(42);
    const err = (r: Message): string | undefined => r.error?.replace('org.freedesktop.DBus.Error.', '');
    assert.equal(err(await c.bus('Hello')), 'Failed');
    assert.deepEqual((await c.bus('GetId')).body, [bus.guid]);
    assert.deepEqual((await c.bus('ListActivatableNames')).body, [['org.freedesktop.DBus']]);
    assert.deepEqual((await c.bus('GetNameOwner', 's', ['org.freedesktop.DBus'])).body, ['org.freedesktop.DBus']);
    assert.equal(err(await c.bus('StartServiceByName', 'su', ['org.none', 0])), 'ServiceUnknown');
    assert.deepEqual((await c.bus('StartServiceByName', 'su', [c.name, 0])).body, [2]);
    assert.deepEqual((await c.bus('GetConnectionUnixProcessID', 's', [c.name])).body, [42]);
    assert.deepEqual((await c.bus('GetConnectionCredentials', 's', [c.name])).body, [new Map([['UnixUserID', { sig: 'u', value: 1000 }], ['ProcessID', { sig: 'u', value: 42 }]])]);
    assert.deepEqual((await c.bus('GetConnectionUnixUser', 's', [c.name])).body, [1000]);
    assert.equal(err(await c.bus('GetConnectionUnixUser', 's', [':1.999'])), 'NameHasNoOwner');
    assert.equal(err(await c.bus('GetConnectionUnixProcessID', 's', [':1.999'])), 'NameHasNoOwner');
    assert.deepEqual((await c.bus('ReloadConfig')).body, []);
    assert.equal(err(await c.bus('AddMatch', 's', ['bad'])), 'MatchRuleInvalid');
    assert.equal(err(await c.bus('RemoveMatch', 's', ["member='M'"])), 'MatchRuleNotFound');
    await c.bus('AddMatch', 's', ["member='M'"]);
    assert.equal((await c.bus('RemoveMatch', 's', ["member='M'"])).type, RETURN);
    assert.equal(err(await c.bus('GetNameOwner', 'u', [1])), 'InvalidArgs');
    assert.equal(err(await c.bus('NoSuch')), 'UnknownMethod');
    const at = (iface: string, member: string, sig = '', body: Value[] = []) => c.ask('org.freedesktop.DBus', '/', iface, member, sig, body);
    assert.equal((await at('org.freedesktop.DBus.Peer', 'Ping')).type, RETURN);
    assert.deepEqual((await at('org.freedesktop.DBus.Peer', 'GetMachineId')).body, [bus.guid]);
    assert.match((await at('org.freedesktop.DBus.Introspectable', 'Introspect')).body[0] as string, /<interface name="org.freedesktop.DBus">/);
    assert.deepEqual((await at('org.freedesktop.DBus.Properties', 'Get', 'ss', ['org.freedesktop.DBus', 'Features'])).body, [{ sig: 'as', value: [] }]);
    assert.equal((await at('org.freedesktop.DBus.Properties', 'GetAll', 's', ['org.freedesktop.DBus'])).type, RETURN);
    assert.equal(err(await at('org.freedesktop.DBus.Properties', 'GetAll', 's', ['a.b'])), 'UnknownInterface');
    // No reply wanted: none sent (the next call's reply is the next message).
    c.call('org.freedesktop.DBus', '/', 'org.freedesktop.DBus', 'GetId', '', [], 1);
    const before = c.messages.length;
    await c.bus('GetId');
    assert.equal(c.messages.length, before + 1);
  });

  it('routing: calls and their replies, unicast and broadcast signals; replies only to calls made; NoReply when the callee goes', async () => {
    const { bus, c } = await setup();
    const d = await join(bus);
    const e = await join(bus);
    // A call to d, its reply from d; another reply from e to the same serial is dropped.
    const serial = c.call(d.name, '/o', 'a.b', 'M', 's', ['hi']);
    const got = await until(() => d.messages.find((m) => m.member === 'M'), 'the call at d');
    assert.deepEqual([got.sender, got.body], [c.name, ['hi']]);
    e.write(e.encode({ type: RETURN, replySerial: serial, dest: c.name, sig: 's', body: ['forged'] }));
    d.write(d.encode({ type: RETURN, replySerial: serial, dest: c.name, sig: 's', body: ['real'] }));
    assert.deepEqual((await c.reply(serial)).body, ['real']);
    d.write(d.encode({ type: RETURN, replySerial: serial, dest: c.name, sig: 's', body: ['twice'] }));
    await d.bus('GetId');
    assert.equal(c.messages.filter((m) => m.replySerial === serial).length, 1);
    // To no one: ServiceUnknown; without a destination: refused.
    assert.equal((await c.ask('org.none', '/', 'a.b', 'M')).error, 'org.freedesktop.DBus.Error.ServiceUnknown');
    assert.equal((await c.reply(c.call(undefined as never, '/', 'a.b', 'M'))).error, 'org.freedesktop.DBus.Error.InvalidArgs');
    // Signals: a broadcast to the rules that match it (the sender's own too), a unicast to its destination alone.
    await c.bus('AddMatch', 's', ["interface='a.b',member='S'"]);
    await e.bus('AddMatch', 's', ["member='T'"]);
    d.write(d.encode({ type: SIGNAL, path: '/o', iface: 'a.b', member: 'S', sig: 'u', body: [1] }));
    await c.signal((m) => m.member === 'S', 'S at c');
    d.write(d.encode({ type: SIGNAL, path: '/o', iface: 'a.b', member: 'T', dest: c.name }));
    await c.signal((m) => m.member === 'T', 'T at c');
    await e.bus('GetId');
    assert.equal(e.messages.some((m) => m.member === 'S' || m.member === 'T'), false);
    // A call waits at e, which goes: NoReply.
    const lost = c.call(e.name, '/o', 'a.b', 'M');
    await until(() => e.messages.find((m) => m.member === 'M'), 'the call at e');
    e.hangUp();
    assert.equal((await c.reply(lost)).error, 'org.freedesktop.DBus.Error.NoReply');
  });

  it('bounds: connections, match rules, names, calls waiting; a connection that does not read is closed alone', async () => {
    const { bus, logs, c } = await setup();
    for (let i = 0; i < LIMITS.rules; i++) c.call('org.freedesktop.DBus', '/', 'org.freedesktop.DBus', 'AddMatch', 's', [`member='M${i}'`], 1);
    assert.equal((await c.bus('AddMatch', 's', ["member='X'"])).error, 'org.freedesktop.DBus.Error.LimitsExceeded');
    for (let i = 0; i < LIMITS.names; i++) c.call('org.freedesktop.DBus', '/', 'org.freedesktop.DBus', 'RequestName', 'su', [`org.n.N${i}`, 0], 1);
    assert.equal((await c.bus('RequestName', 'su', ['org.n.X', 0])).error, 'org.freedesktop.DBus.Error.LimitsExceeded');
    const d = await join(bus);
    for (let i = 0; i < LIMITS.replies; i++) c.call(d.name, '/', 'a.b', 'M');
    assert.equal((await c.ask(d.name, '/', 'a.b', 'M')).error, 'org.freedesktop.DBus.Error.LimitsExceeded');
    // Connections: past the bound, a new one is closed at once.
    const more: Peer[] = [];
    for (let i = 2; i < LIMITS.connections; i++) {
      const p = new Peer();
      void bus.serve(p);
      more.push(p);
    }
    const over = new Peer(77);
    void bus.serve(over);
    assert.equal(over.closed, true);
    assert.match(logs.at(-1)!, /more than 128 connections: process 77's is closed/);
    for (const p of more) p.hangUp();
    await until(() => more.every((p) => p.closed), 'the others closed');
    // A client that stops reading: past LIMITS.queued it is closed; c goes on.
    const slow = await join(bus, 66);
    slow.sendLimit = slow.received;
    await slow.bus('AddMatch', 's', ["member='Big'"]).catch(() => {});
    slow.sendLimit = slow.received;
    for (let i = 0; i * 512 * 1024 <= LIMITS.queued && !slow.closed; i++) {
      d.write(d.encode({ type: SIGNAL, path: '/', iface: 'a.b', member: 'Big', sig: 'ay', body: [new Uint8Array(512 * 1024)] }));
      await tick();
    }
    await until(() => slow.closed, 'the slow one closed');
    assert.match(logs.join('\n'), /process 66 \(:1\.\d+\) does not read what it is sent \(.*\): its connection is closed/);
    assert.equal((await c.bus('GetId')).type, RETURN);
  });

  it('match rules: 2048 on the bus, LimitsExceeded past them; a signal to all of them takes little time', async () => {
    assert.deepEqual([LIMITS.allRules, LIMITS.ruleArgs], [2048, 8]);
    const { bus, c } = await setup();
    const peers: Peer[] = [c];
    for (let i = 1; i < 128; i++) peers.push(await join(bus, 200 + i));
    // 16 rules each, each with 8 argN keys that match a signal's first 7 arguments and not its 8th: the most work a rule takes.
    const rule = (k: number): string => `type='signal',interface='a.b',member='S',${Array.from({ length: 7 }, (_, i) => `arg${i}='v${i}'`).join(',')},arg7='no${k}'`;
    for (const p of peers) for (let k = 0; k < 16; k++) p.call('org.freedesktop.DBus', '/', 'org.freedesktop.DBus', 'AddMatch', 's', [rule(k)], 1);
    await Promise.all(peers.map((p) => p.bus('GetId')));
    assert.equal((await c.bus('AddMatch', 's', ["member='X'"])).error, 'org.freedesktop.DBus.Error.LimitsExceeded');
    // A connection that goes gives its back.
    const gone = peers.pop()!;
    gone.hangUp();
    await until(() => gone.closed, 'the one gone');
    assert.equal((await c.bus('AddMatch', 's', ["member='X'"])).type, RETURN);
    const body = Array.from({ length: 8 }, (_, i) => `v${i}${'.'.repeat(70)}`.slice(0, i < 7 ? 2 : 72));
    const n = 200;
    const t = performance.now();
    for (let i = 0; i < n; i++) c.write(c.encode({ type: SIGNAL, path: '/', iface: 'a.b', member: 'S', sig: 'ssssssss', body }));
    await c.bus('GetId');
    const ms = (performance.now() - t) / n;
    console.log(`a signal matched against 2048 rules of 8 argN: ${ms.toFixed(3)} ms`);
    assert.ok(ms < 20, `${ms} ms a signal`);
  });

  it('a message in single bytes: what the bus holds is in proportion to them, and it takes little time', async () => {
    const b = new Bytes();
    for (let i = 0; i < 200_000; i++) b.push(Uint8Array.of(i & 0xff));
    assert.equal(b.length, 200_000);
    assert.ok(b.capacity <= 2 * 200_000, `${b.capacity} bytes held`);
    assert.deepEqual([...b.head(3)], [0, 1, 2]);
    b.drop(200_000);
    assert.equal(b.capacity, 4096, 'back to its first size once empty');
    // Through a connection: a call of 200 000 bytes written one byte at a time.
    const { bus, c } = await setup();
    const d = await join(bus);
    const m = c.encode({ type: CALL, flags: 1, path: '/', member: 'Bytes', dest: d.name, sig: 'ay', body: [new Uint8Array(200_000 - 100)] });
    const t = performance.now();
    for (const byte of m) c.write(Uint8Array.of(byte));
    await until(() => d.messages.find((x) => x.member === 'Bytes'), 'the call in single bytes', 20_000);
    const ms = performance.now() - t;
    assert.ok(ms < 10_000, `${Math.round(ms)} ms`);
  });

  it('passed on, a body is not decoded: as it came, unchecked, quickly; for match rules with argN, once', async () => {
    const { bus, c } = await setup();
    const d = await join(bus);
    // A boolean of 3 to d: the bus passes it on (d, as any peer, checks what it reads); to the bus it would close c.
    const bad = c.encode({ type: CALL, flags: 1, dest: d.name, path: '/', member: 'Bad', sig: 'b', body: [true] });
    bad[bad.length - 4] = 3;
    c.write(bad);
    const got = await until(() => d.messages.find((m) => m.member === 'Bad'), 'the malformed call at d');
    assert.throws(() => got.body, /a boolean of 3/);
    assert.equal(c.closed, false);
    // 1 MiB of empty arrays (aay): passed on without being decoded.
    const n = (LIMITS.message - 1024) / 4;
    const big = c.encode({ type: CALL, flags: 1, dest: d.name, path: '/', member: 'Big', sig: 'aay', body: [Array.from({ length: n }, () => new Uint8Array(0))] });
    const t = performance.now();
    c.write(big);
    await until(() => d.received > big.length, 'the 1 MiB call at d', 10_000);
    console.log(`a call of 1 MiB of empty arrays passed on: ${(performance.now() - t).toFixed(1)} ms`);
    // A rule with argN: the signal's body decoded, for it; a malformed one then closes its sender.
    await d.bus('AddMatch', 's', ["member='S',arg0='x'"]);
    c.write(c.encode({ type: SIGNAL, path: '/', iface: 'a.b', member: 'S', sig: 's', body: ['x'] }));
    await d.signal((m) => m.member === 'S', 'S at d');
    const worse = c.encode({ type: SIGNAL, path: '/', iface: 'a.b', member: 'S', sig: 'b', body: [true] });
    worse[worse.length - 4] = 3;
    c.write(worse);
    await until(() => c.closed, 'c closed');
  });

  it('bytes not read: 2 MiB a connection, 32 MiB the bus; past those, the one with the most goes first, logged', async () => {
    assert.deepEqual([LIMITS.queued, LIMITS.allQueued], [2 * LIMITS.message, 32 << 20]);
    const { bus, logs, c: w } = await setup(5);
    const body = new Uint8Array(LIMITS.message - 1024);
    const big = (to: Peer): void => w.write(w.encode({ type: CALL, flags: 1, path: '/', member: 'M', dest: to.name, sig: 'ay', body: [body] }));
    const readers: Peer[] = [];
    for (let i = 0; i < 32; i++) {
      const r = await join(bus, 100 + i);
      r.sendLimit = r.received;
      readers.push(r);
    }
    // One reader is sent two (just below its 2 MiB), each of the others one: past 32 MiB with the last, the first goes.
    const [most, second] = readers;
    big(most);
    big(most);
    for (const r of readers.slice(1, -1)) big(r);
    await w.bus('GetId');
    assert.equal(readers.some((r) => r.closed), false);
    big(readers.at(-1)!);
    await until(() => most.closed, 'the one with the most closed');
    assert.ok(bus.queued <= LIMITS.allQueued, `${bus.queued} bytes wait`);
    assert.equal(readers.filter((r) => r.closed).length, 1);
    assert.match(logs.join('\n'), /process 100 \(:1\.\d+\) does not read what it is sent \(it has the most of the \d+ bytes not read on the bus \(at most 33554432\)\)/);
    // A third to another: past its own 2 MiB, it goes.
    big(second);
    big(second);
    await until(() => second.closed, 'the second closed');
    assert.match(logs.at(-1)!, /process 101 .* has more than 2097152 bytes it did not read/);
    // The writer goes on; what waits for those closed no longer counts.
    assert.equal((await w.bus('GetId')).type, RETURN);
    assert.ok(bus.queued < 31 * LIMITS.message);
  });

  it('a message not sent to its end counts with the bytes not read: the one that holds the most goes first, logged', async () => {
    const { bus, logs, c: w } = await setup(5);
    // Each sends all but the last byte of a call of a message's size: about 1 MiB the bus holds for it.
    const half = (c: Peer): void => {
      const m = c.encode({ type: CALL, path: '/', member: 'M', dest: w.name, sig: 'ay', body: [new Uint8Array(LIMITS.message - 1024)] });
      c.write(m.subarray(0, m.length - 1));
    };
    const senders: Peer[] = [];
    for (let i = 0; i < 32; i++) {
      const c = await join(bus, 200 + i);
      half(c);
      senders.push(c);
    }
    await w.bus('GetId');
    assert.equal(senders.some((c) => c.closed), false);
    assert.ok(bus.queued > 31 * LIMITS.message, `${bus.queued} bytes held`);
    // One more: past 32 MiB, one of them goes; a sender that finishes its message is no longer counted for it.
    const last = await join(bus, 300);
    half(last);
    await until(() => senders.concat(last).some((c) => c.closed), 'one closed');
    assert.ok(bus.queued <= LIMITS.allQueued, `${bus.queued} bytes held`);
    assert.match(logs.join('\n'), /process \d+ \(:1\.\d+\) does not finish the message it sends \(it has the most of the \d+ bytes held on the bus \(at most 33554432\)\)/);
    const open = senders.find((c) => !c.closed)!;
    const before = bus.queued;
    open.write(new Uint8Array(1));
    await open.bus('GetId');
    assert.ok(bus.queued < before - LIMITS.message / 2, `${before} then ${bus.queued}`);
  });
});

describe('session bus: the file chooser portal (portal.ts)', () => {
  function portalSetup() {
    const logs: string[] = [];
    const bus = new Bus((m) => logs.push(m));
    const portal = new FilePortal(bus, (pid) => (pid === 7 ? { app: 'editor', window: 3 } : { app: 'prog', window: null }), (m) => logs.push(m));
    const events: FileAskEvent[] = [];
    return { bus, portal, logs, events, tell: (e: FileAskEvent) => events.push(e) };
  }
  /** Asks for a file chooser; but for `rule` false, with a match rule for Responses first (as rfd does: RULE_WAIT_MS). */
  const ruled = new WeakSet<Peer>();
  const open = async (c: Peer, method = 'OpenFile', options: [string, { sig: string; value: Value }][] = [], title = 'Open a text', rule = true) => {
    if (rule && !ruled.has(c)) {
      ruled.add(c);
      await c.bus('AddMatch', 's', ["type='signal',interface='org.freedesktop.portal.Request',member='Response'"]);
    }
    return c.ask(PORTAL, PORTAL_PATH, 'org.freedesktop.portal.FileChooser', method, 'ssa{sv}', ['', title, new Map<Value, Value>(options)]);
  };
  const response = (c: Peer, path: string) => c.signal((m) => m.member === 'Response' && m.path === path, `Response on ${path}`);
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(`${s}\0`);
  const TEXT = ['Text', [[0, '*.txt'], [1, 'text/plain']]];
  const ALL_FILES = ['All', [[0, '*']]];

  it('without a page: no portal on the bus (ServiceUnknown at once); with one and no one to ask: 2', async () => {
    const { bus, portal } = portalSetup();
    const c = await join(bus, 7);
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.ServiceUnknown');
    assert.deepEqual((await c.bus('NameHasOwner', 's', [PORTAL])).body, [false]);
    portal.attach();
    const r = await open(c, 'OpenFile', [['handle_token', { sig: 's', value: 'tok1' }]]);
    const path = `${PORTAL_PATH}/request/${c.name.slice(1).replace('.', '_')}/tok1`;
    assert.deepEqual(r.body, [path]);
    assert.deepEqual((await response(c, path)).body, [2, new Map()]);
  });

  it('a Response goes once its caller read all it was sent and looked for more, and a rule matches it, or RULE_WAIT_MS after without one', async () => {
    const { bus, portal } = portalSetup();
    portal.attach();
    // A client that has not looked for more yet: the Response waits, and comes after it does, each time asked (ms: LOOK_WAIT_MS).
    const c = await join(bus, 7);
    const looks: ((v?: void) => void)[] = [];
    const waits: number[] = [];
    c.idle = (ms) => new Promise<void>((r) => (waits.push(ms), looks.push(r)));
    const r1 = await open(c);
    await c.bus('GetId');
    assert.equal(c.messages.some((m) => m.member === 'Response'), false, 'not before it looked for more');
    assert.deepEqual(waits, [LOOK_WAIT_MS]);
    looks[0]();
    await until(() => looks.length === 2, '(a) asked again for the Response');
    assert.equal(c.messages.some((m) => m.member === 'Response'), false, 'not before it looked again');
    const t1 = performance.now();
    looks[1]();
    await response(c, r1.body[0] as string);
    assert.ok(performance.now() - t1 < 100, 'at once after it looked: the rule is there');
    // A rule added later (as Qt 5 does): the Response comes with it.
    const d = await join(bus, 8);
    const r2 = await open(d, 'OpenFile', [], 'T', false);
    const path = r2.body[0] as string;
    await d.bus('GetId');
    assert.equal(d.messages.some((m) => m.member === 'Response'), false, 'not without a rule');
    const t2 = performance.now();
    await d.bus('AddMatch', 's', [`type='signal',sender='${PORTAL}',path='${path}',interface='org.freedesktop.portal.Request',member='Response'`]);
    await response(d, path);
    assert.ok(performance.now() - t2 < 100, 'with the rule');
    // No rule ever: RULE_WAIT_MS after the read.
    const e = await join(bus, 9);
    const t3 = performance.now();
    const r3 = await open(e, 'OpenFile', [], 'T', false);
    await response(e, r3.body[0] as string);
    const ms = performance.now() - t3;
    assert.ok(ms >= RULE_WAIT_MS - 5 && ms < RULE_WAIT_MS + 300, `${ms} ms`);
  });

  it('a question with the options as asked, its answer as file:// URIs and the filter chosen', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus, 7);
    await c.bus('AddMatch', 's', [`type='signal',sender='${PORTAL}',interface='org.freedesktop.portal.Request',member='Response'`]);
    const r = await open(c, 'OpenFile', [
      ['handle_token', { sig: 's', value: 'a' }],
      ['multiple', { sig: 'b', value: true }],
      ['accept_label', { sig: 's', value: '_Open __it' }],
      ['filters', { sig: 'a(sa(us))', value: [TEXT, ALL_FILES] }],
      ['current_filter', { sig: '(sa(us))', value: ALL_FILES }],
      ['current_folder', { sig: 'ay', value: bytes('/tmp') }],
      ['modal', { sig: 'b', value: true }],
      ['x-own', { sig: 'a{sv}', value: new Map() }],
    ]);
    const path = r.body[0] as string;
    const { type, ...ask } = await until(() => events[0], 'the ask');
    assert.equal(type, 'fileAsk');
    assert.deepEqual(ask, {
      ask: 1, pid: 7, app: 'editor', window: 3, kind: 'open', multiple: true, title: 'Open a text', acceptLabel: 'Open _it',
      filters: [{ name: 'Text', patterns: ['*.txt'], mimes: ['text/plain'] }, { name: 'All', patterns: ['*'], mimes: [] }],
      currentFilter: 1, currentName: '', currentFolder: '/tmp',
    });
    portal.answer(1, { paths: ['/tmp/a b.txt', '/root/ü'], filter: 0 });
    const res = await response(c, path);
    assert.deepEqual(res.body, [0, new Map([['uris', { sig: 'as', value: ['file:///tmp/a%20b.txt', 'file:///root/%C3%BC'] }], ['current_filter', { sig: '(sa(us))', value: TEXT }]])]);
    assert.equal(res.sender, c.name.replace(/\d+$/, (n) => String(Number(n) - 1)), 'from the portal, which joined before c');
    // Answered: the embedder does not hear it is void.
    assert.equal(events.length, 1);
  });

  it('save, folder, SaveFiles; the options each method takes', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus, 9);
    const asks = (): Extract<FileAskEvent, { type: 'fileAsk' }>[] => events.filter((e) => e.type === 'fileAsk') as never;
    const save = await open(c, 'SaveFile', [['current_name', { sig: 's', value: 'out.txt' }], ['current_filter', { sig: '(sa(us))', value: TEXT }], ['multiple', { sig: 'b', value: true }]], 'Save as');
    await until(() => asks().length === 1, 'save');
    assert.deepEqual(asks()[0], { type: 'fileAsk', ask: 1, pid: 9, app: 'prog', window: null, kind: 'save', multiple: false, title: 'Save as', acceptLabel: '', filters: [{ name: 'Text', patterns: ['*.txt'], mimes: ['text/plain'] }], currentFilter: 0, currentName: 'out.txt', currentFolder: '' });
    portal.answer(1, { paths: ['/root/out.txt'] });
    assert.deepEqual((await response(c, save.body[0] as string)).body, [0, new Map([['uris', { sig: 'as', value: ['file:///root/out.txt'] }], ['current_filter', { sig: '(sa(us))', value: TEXT }]])]);
    // A file saved again: its folder and name.
    await open(c, 'SaveFile', [['current_file', { sig: 'ay', value: bytes('/home/u/doc.md') }]]);
    await until(() => asks().length === 2, 'save again');
    assert.deepEqual([asks()[1].currentFolder, asks()[1].currentName], ['/home/u', 'doc.md']);
    const folder = await open(c, 'OpenFile', [['directory', { sig: 'b', value: true }]]);
    await until(() => asks().length === 3, 'folder');
    assert.deepEqual([asks()[2].kind, asks()[2].multiple], ['folder', false]);
    portal.answer(3, { paths: ['/tmp'] });
    assert.deepEqual((await response(c, folder.body[0] as string)).body[1], new Map([['uris', { sig: 'as', value: ['file:///tmp'] }]]));
    const many = await open(c, 'SaveFiles', [['files', { sig: 'aay', value: [bytes('a.txt'), bytes('/x/b.txt')] }]]);
    await until(() => asks().length === 4, 'SaveFiles');
    assert.deepEqual([asks()[3].kind, asks()[3].multiple], ['folder', false]);
    portal.answer(4, { paths: ['/out/'] });
    assert.deepEqual((await response(c, many.body[0] as string)).body[1], new Map([['uris', { sig: 'as', value: ['file:///out/a.txt', 'file:///out/b.txt'] }]]));
  });

  it('a cancel; answers that are none are a cancel, logged; each answer once', async () => {
    const { bus, portal, logs, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus, 7);
    const replies: unknown[] = [{ cancel: true }, null, 'x', { paths: [] }, { paths: ['rel'] }, { paths: ['/a\0b'] }, { paths: ['/a', '/b'] }, { paths: ['/a'], filter: 5 }, { paths: ['/tmp/\uD800x'] }];
    for (const [i, reply] of replies.entries()) {
      const r = await open(c);
      await until(() => events.length === i + 1, 'asked');
      portal.answer(i + 1, reply);
      portal.answer(i + 1, { paths: ['/late'] });
      assert.deepEqual((await response(c, r.body[0] as string)).body, [1, new Map()], JSON.stringify(reply));
    }
    assert.equal(logs.filter((l) => /^portal: the answer to file ask \d+ is taken as a cancel$/.test(l)).length, replies.length - 1);
    assert.equal(c.messages.filter((m) => m.member === 'Response').length, replies.length);
    assert.equal(events.filter((e) => e.type === 'fileAskGone').length, 0);
  });

  it('Close voids the question (no Response); the caller leaving too; the page going answers 2, then the name goes', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus, 7);
    const d = await join(bus, 7);
    await c.bus('AddMatch', 's', [`type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${PORTAL}'`]);
    const r1 = (await open(c)).body[0] as string;
    await until(() => events.length === 1, 'ask 1');
    // Only its caller closes it.
    assert.equal((await d.ask(PORTAL, r1, 'org.freedesktop.portal.Request', 'Close')).error, 'org.freedesktop.DBus.Error.AccessDenied');
    assert.equal((await c.ask(PORTAL, r1, 'org.freedesktop.portal.Request', 'Close')).type, RETURN);
    assert.deepEqual(events[1], { type: 'fileAskGone', ask: 1 });
    portal.answer(1, { paths: ['/a'] });
    await open(d);
    await until(() => events.length === 3, 'ask 2');
    d.hangUp();
    await until(() => events.length === 4, 'gone 2');
    assert.deepEqual(events[3], { type: 'fileAskGone', ask: 2 });
    const r3 = (await open(c)).body[0] as string;
    const r4 = (await open(c)).body[0] as string;
    await until(() => events.length === 6, 'asks 3 and 4');
    portal.detach();
    for (const p of [r3, r4]) assert.deepEqual((await response(c, p)).body, [2, new Map()]);
    const gone = await c.signal((m) => m.member === 'NameOwnerChanged' && m.body[2] === '', 'the name gone');
    // The Responses came before the name went.
    assert.ok(c.messages.indexOf(gone) > c.messages.findIndex((m) => m.path === r4));
    assert.deepEqual(events.slice(6), [{ type: 'fileAskGone', ask: 3 }, { type: 'fileAskGone', ask: 4 }]);
    assert.equal(c.messages.some((m) => m.path === r1 && m.member === 'Response'), false);
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.ServiceUnknown');
    // The one asking stops: the questions waiting are answered 2.
    portal.attach();
    const r5 = (await open(c)).body[0] as string;
    await until(() => events.length === 9, 'ask 5');
    portal.watch(null);
    assert.deepEqual((await response(c, r5)).body, [2, new Map()]);
  });

  it('the page gone, while a Response still waits to go: calls are answered ServiceUnknown at once, nothing is kept; the page back, the Response goes at once', async () => {
    const { bus, portal, events, tell } = portalSetup();
    const { requests, asks, held, mine } = portal as unknown as Record<'requests' | 'asks' | 'held' | 'mine', Map<unknown, unknown>>;
    const left = () => requests.size + asks.size + held.size + mine.size;
    portal.attach();
    portal.watch(tell);
    // d adds no rule: its Response is held RULE_WAIT_MS, and the portal leaves the bus only after.
    const d = await join(bus, 8);
    const c = await join(bus, 7);
    const r1 = (await open(d, 'OpenFile', [], 'T', false)).body[0] as string;
    const r2 = (await open(c)).body[0] as string;
    await until(() => events.length === 2, 'asks 1 and 2');
    portal.detach();
    assert.deepEqual((await response(c, r2)).body, [2, new Map()]);
    // As a program does on that 2: it asks again (zbus's SaveFile, then rfd's OpenFile), and falls back to its own dialog.
    const t = performance.now();
    const again = await Promise.all([open(c, 'SaveFile'), open(c)]);
    assert.ok(performance.now() - t < 250, 'at once');
    assert.deepEqual(again.map((m) => m.error), Array(2).fill('org.freedesktop.DBus.Error.ServiceUnknown'));
    assert.deepEqual([requests.size, asks.size, held.size, mine.size], [0, 0, 1, 1], "d's Response alone, still held");
    assert.deepEqual((await response(d, r1)).body, [2, new Map()]);
    assert.deepEqual((await c.bus('NameHasOwner', 's', [PORTAL])).body, [false]);
    assert.deepEqual([events.length, left()], [4, 0]);
    // Again; the page comes back before the Response went: it goes at once, and the new portal answers.
    portal.attach();
    const r3 = (await open(d, 'OpenFile', [], 'T', false)).body[0] as string;
    await until(() => events.length === 5, 'ask 3');
    portal.detach();
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.ServiceUnknown');
    assert.equal(held.size, 1);
    const t2 = performance.now();
    portal.attach();
    assert.deepEqual((await response(d, r3)).body, [2, new Map()]);
    assert.ok(performance.now() - t2 < 250, 'at once');
    const r4 = (await open(c)).body[0] as string;
    await until(() => events.length === 7, 'ask 4');
    portal.answer(4, { paths: ['/tmp/a'] });
    assert.equal((await response(c, r4)).body[0], 0);
    assert.equal(left(), 0);
  });

  it('version, Introspect along the path, Properties, Ping; methods and objects it has not', async () => {
    const { bus, portal } = portalSetup();
    portal.attach();
    const c = await join(bus);
    const P = 'org.freedesktop.DBus.Properties';
    assert.deepEqual((await c.ask(PORTAL, PORTAL_PATH, P, 'Get', 'ss', ['org.freedesktop.portal.FileChooser', 'version'])).body, [{ sig: 'u', value: 4 }]);
    assert.deepEqual((await c.ask(PORTAL, PORTAL_PATH, P, 'GetAll', 's', ['org.freedesktop.portal.FileChooser'])).body, [new Map([['version', { sig: 'u', value: 4 }]])]);
    assert.deepEqual((await c.ask(PORTAL, PORTAL_PATH, P, 'GetAll', 's', ['org.freedesktop.DBus.Peer'])).body, [new Map()]);
    assert.equal((await c.ask(PORTAL, PORTAL_PATH, P, 'Set', 'ssv', ['org.freedesktop.portal.FileChooser', 'version', { sig: 'u', value: 1 }])).error, 'org.freedesktop.DBus.Error.PropertyReadOnly');
    assert.equal((await c.ask(PORTAL, PORTAL_PATH, P, 'Get', 'ss', ['a.b', 'c'])).error, 'org.freedesktop.DBus.Error.InvalidArgs');
    const xml = (await c.ask(PORTAL, PORTAL_PATH, 'org.freedesktop.DBus.Introspectable', 'Introspect')).body[0] as string;
    assert.match(xml, /<interface name="org.freedesktop.portal.FileChooser">/);
    assert.match(xml, /<property name="version" type="u" access="read"\/>/);
    for (const [path, child] of [['/', 'org'], ['/org', 'freedesktop'], ['/org/freedesktop/portal', 'desktop']]) {
      assert.match((await c.ask(PORTAL, path, 'org.freedesktop.DBus.Introspectable', 'Introspect')).body[0] as string, new RegExp(`<node name="${child}"/>`), path);
    }
    assert.equal((await c.ask(PORTAL, PORTAL_PATH, 'org.freedesktop.DBus.Peer', 'Ping')).type, RETURN);
    assert.equal((await c.ask(PORTAL, PORTAL_PATH, 'a.b', 'Nope')).error, 'org.freedesktop.DBus.Error.UnknownMethod');
    assert.equal((await c.ask(PORTAL, '/elsewhere', 'a.b', 'Nope')).error, 'org.freedesktop.DBus.Error.UnknownObject');
  });

  it('options past their bounds are let go, not refused: the FileAsk is within them', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus);
    const L = FILE_ASK_LIMITS;
    assert.deepEqual(L, { filters: 256, patterns: 256, pattern: 255, text: 1024, name: 255, path: 4096, paths: 4096 });
    // A title of 1023 ASCII bytes and a 3-byte character: cut before the character, at 1023 bytes.
    const title = `${'T'.repeat(L.text - 1)}中`;
    const long = 'p'.repeat(L.pattern + 1);
    const rules = [...Array.from({ length: L.patterns + 3 }, (_, i) => [0, `*.${i}`]), [0, long], [1, long], ...Array.from({ length: L.patterns + 2 }, () => [1, 'text/plain'])];
    const filters = [[`${'N'.repeat(L.text)}é`, rules], ...Array.from({ length: L.filters + 5 }, () => ALL_FILES)];
    const r = await open(c, 'SaveFile', [
      ['filters', { sig: 'a(sa(us))', value: filters }],
      ['current_name', { sig: 's', value: 'n'.repeat(L.name + 1) }],
      ['current_folder', { sig: 'ay', value: new Uint8Array(L.path + 2).fill(0x61) }],
    ], title);
    assert.equal(r.type, RETURN);
    const ask = await until(() => events.find((e) => e.type === 'fileAsk'), 'the ask') as Extract<FileAskEvent, { type: 'fileAsk' }>;
    assert.equal(ask.title, 'T'.repeat(L.text - 1));
    assert.equal(ask.filters.length, L.filters);
    assert.equal(ask.filters[0].name, 'N'.repeat(L.text));
    assert.deepEqual([ask.filters[0].patterns.length, ask.filters[0].mimes.length], [L.patterns, L.patterns]);
    assert.ok(!ask.filters[0].patterns.includes(long) && !ask.filters[0].mimes.includes(long));
    assert.deepEqual([ask.currentName, ask.currentFolder], ['', '']);
    // An application's name is cut too.
    const bus2 = new Bus();
    const p2 = new FilePortal(bus2, () => ({ app: 'a'.repeat(L.text + 10), window: null }), () => {});
    const heard: FileAskEvent[] = [];
    p2.attach();
    p2.watch((e) => heard.push(e));
    await open(await join(bus2));
    assert.equal((heard[0] as { app: string }).app, 'a'.repeat(L.text));
  });

  it('a filter whose patterns were all let go is not offered; the answer\'s filter is still the one chosen', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus);
    const gone = ['Gone', [[0, 'p'.repeat(FILE_ASK_LIMITS.pattern + 1)]]];
    const r = await open(c, 'OpenFile', [
      ['filters', { sig: 'a(sa(us))', value: [gone, TEXT, ALL_FILES] }],
      ['current_filter', { sig: '(sa(us))', value: gone }],
    ]);
    const ask = await until(() => events.find((e) => e.type === 'fileAsk'), 'the ask') as Extract<FileAskEvent, { type: 'fileAsk' }>;
    assert.deepEqual(ask.filters.map((f) => f.name), ['Text', 'All']);
    assert.equal(ask.currentFilter, null);
    portal.answer(ask.ask, { paths: ['/a.txt'], filter: 1 });
    const [, results] = (await response(c, r.body[0] as string)).body as [number, Map<string, { value: Value }>];
    assert.deepEqual(results.get('current_filter')!.value, ALL_FILES);
    // Its own filter alone, all let go: none.
    const r2 = await open(c, 'OpenFile', [['current_filter', { sig: '(sa(us))', value: gone }]]);
    const ask2 = await until(() => events.filter((e) => e.type === 'fileAsk')[1], 'the second ask') as Extract<FileAskEvent, { type: 'fileAsk' }>;
    assert.deepEqual([ask2.filters, ask2.currentFilter], [[], null]);
    portal.answer(ask2.ask, { paths: ['/a.txt'] });
    assert.equal(((await response(c, r2.body[0] as string)).body[1] as Map<string, unknown>).has('current_filter'), false);
  });

  it('an answer past the bounds is a cancel (the chooser\'s check, checkAnswer); one whose Response a message cannot hold ends 2; both logged', async () => {
    const { bus, portal, logs, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus, 7);
    const many = [['multiple', { sig: 'b', value: true }]] as [string, { sig: string; value: Value }][];
    const cases: [unknown, number, RegExp][] = [
      [{ paths: Array.from({ length: FILE_ASK_LIMITS.paths + 1 }, (_, i) => `/${i}`) }, 1, /is taken as a cancel$/],
      [{ paths: [`/${'a'.repeat(FILE_ASK_LIMITS.path)}`] }, 1, /is taken as a cancel$/],
      [{ paths: Array.from({ length: 300 }, (_, i) => `/${String(i).padEnd(4000, 'x')}`) }, 2, /its Response is more than a message holds: the request ends \(2\)$/],
    ];
    for (const [i, [reply, code, why]] of cases.entries()) {
      const r = await open(c, 'OpenFile', many);
      await until(() => events.length === i + 1, 'asked');
      portal.answer(i + 1, reply);
      assert.deepEqual((await response(c, r.body[0] as string)).body, [code, new Map()]);
      assert.match(logs.at(-1)!, why);
    }
  });

  /**
   * A portal whose desktop chooser is the test's: each pick() it makes is in `choosers` (its options, what answers it, whether
   * the portal closed it); `refuse` makes the next pick() reject with that errno. Process 7 has window 3, 8 window 4
   * (gone: ENOENT), others none.
   */
  /** Asks for a chooser until one opens for `c` (2 meanwhile: no room, or the bucket empty); how many were refused. */
  const openWhen = async (c: Peer, choosers: unknown[]): Promise<number> => {
    for (let refused = 0; ; refused++) {
      const n = choosers.length;
      const r = (await open(c)).body[0] as string;
      const got = await until(() => (choosers.length > n ? 'open' : c.messages.some((m) => m.member === 'Response' && m.path === r) && 'refused'), 'a chooser or 2');
      if (got === 'open') return refused;
    }
  };
  function chooserSetup() {
    const logs: string[] = [];
    const bus = new Bus((m) => logs.push(m));
    const choosers: { o: PickOptions; answer: (a: unknown) => void; closed: boolean }[] = [];
    const refuse: number[] = [];
    let ids = 100;
    const byId = new Map<number, (typeof choosers)[number]>();
    const chooser: Chooser = {
      pick: (o, shown) => {
        const errno = o.window === 4 ? 2 : refuse.shift();
        if (errno) return Promise.reject(Object.assign(new Error(`E${errno}`), { errno }));
        return new Promise<PickAnswer>((resolve) => {
          const e = { o, answer: (a: unknown) => (byId.delete(id), resolve(a as PickAnswer)), closed: false };
          const id = ids++;
          byId.set(id, e);
          choosers.push(e);
          shown(id);
        });
      },
      // As the display's close(): ENOENT for a window gone.
      close: (id) => {
        const e = byId.get(id);
        if (!e) throw Object.assign(new Error(`ENOENT: no window ${id}`), { errno: 2 });
        e.closed = true;
        e.answer({ cancel: true });
      },
    };
    const windows: Record<number, number> = { 7: 3, 8: 4 };
    const portal = new FilePortal(bus, (pid) => ({ app: `app${pid}`, window: windows[pid] ?? null }), (m) => logs.push(m), chooser);
    const events: FileAskEvent[] = [];
    return { bus, portal, logs, events, choosers, refuse, tell: (e: FileAskEvent) => events.push(e) };
  }

  it('the desktop\'s chooser answers where no handler does: the options as PickOptions, its answer checked as the embedder\'s', async () => {
    const { bus, portal, choosers, logs } = chooserSetup();
    portal.attach();
    const c = await join(bus, 7);
    const r = await open(c, 'SaveFile', [
      ['accept_label', { sig: 's', value: '_Keep' }],
      ['filters', { sig: 'a(sa(us))', value: [TEXT, ALL_FILES] }],
      ['current_filter', { sig: '(sa(us))', value: ALL_FILES }],
      ['current_name', { sig: 's', value: '新 #1.txt' }],
      ['current_folder', { sig: 'ay', value: bytes('/root/Documents') }],
    ], 'Keep it');
    await until(() => choosers.length === 1, 'the chooser');
    assert.deepEqual(choosers[0].o, {
      kind: 'save', multiple: false, title: 'Keep it', acceptLabel: 'Keep', window: 3, app: 'app7', currentFilter: 1, currentName: '新 #1.txt', currentFolder: '/root/Documents',
      filters: [{ name: 'Text', patterns: ['*.txt'], mimes: ['text/plain'] }, { name: 'All', patterns: ['*'], mimes: [] }],
    });
    choosers[0].answer({ paths: ['/root/Documents/新 #1 %?.txt'], filter: 0 });
    const [code, results] = (await response(c, r.body[0] as string)).body as [number, Map<string, { value: Value }>];
    assert.deepEqual([code, results.get('uris')!.value, results.get('current_filter')!.value], [0, ['file:///root/Documents/%E6%96%B0%20%231%20%25%3F.txt'], TEXT]);
    // What checkAnswer takes for none (here two paths for one) is a cancel, logged; so is the chooser's own cancel, not logged.
    for (const [reply, logged] of [[{ paths: ['/a', '/b'] }, 1], [{ cancel: true }, 0]] as const) {
      const before = logs.length;
      const r2 = await open(c);
      await until(() => choosers.at(-1)!.o.kind === 'open' && !choosers.at(-1)!.closed, 'the chooser');
      choosers.at(-1)!.answer(reply);
      assert.deepEqual((await response(c, r2.body[0] as string)).body, [1, new Map()]);
      assert.equal(logs.slice(before).filter((l) => /is taken as a cancel$/.test(l)).length, logged);
    }
  });

  it('the chooser goes with its request: Close, the caller leaving, the page going (2); no window: one alone; none at all: 2', async () => {
    const { bus, portal, choosers, refuse, logs } = chooserSetup();
    portal.attach();
    const c = await join(bus, 7);
    const r1 = (await open(c)).body[0] as string;
    await until(() => choosers.length === 1, 'chooser 1');
    assert.equal((await c.ask(PORTAL, r1, 'org.freedesktop.portal.Request', 'Close')).type, RETURN);
    assert.equal(choosers[0].closed, true);
    const d = await join(bus, 9);
    await open(d);
    await until(() => choosers.length === 2, 'chooser 2');
    d.hangUp();
    await until(() => choosers[1].closed, 'closed as its caller left');
    // Its window gone (ENOENT): alone, in the middle.
    const e = await join(bus, 8);
    const r3 = (await open(e)).body[0] as string;
    await until(() => choosers.length === 3, 'chooser 3');
    assert.equal(choosers[2].o.window, null);
    portal.detach();
    assert.equal(choosers[2].closed, true);
    assert.deepEqual((await response(e, r3)).body, [2, new Map()]);
    // No desktop (EOPNOTSUPP): 2 at once, not logged; another failure (EAGAIN): 2, logged.
    portal.attach();
    for (const errno of [95, 11]) {
      const before = logs.length;
      refuse.push(errno);
      const r = (await open(c)).body[0] as string;
      assert.deepEqual((await response(c, r)).body, [2, new Map()]);
      assert.equal(logs.slice(before).filter((l) => l.includes("the desktop's file chooser")).length, errno === 95 ? 0 : 1);
    }
    assert.equal(choosers.length, 3);
    assert.equal(c.messages.filter((m) => m.member === 'Response' && m.path === r1).length, 0);
  });

  it('choosers are bounded: one a window (a connection with no window), PORTAL_LIMITS.choosers in all; past them 2 at once, logged', async () => {
    const { bus, portal, choosers, logs } = chooserSetup();
    portal.attach();
    const c = await join(bus, 7);
    await open(c);
    await until(() => choosers.length === 1, 'the first');
    const r = (await open(c)).body[0] as string;
    assert.deepEqual((await response(c, r)).body, [2, new Map()]);
    assert.match(logs.at(-1)!, /file ask 2: a file chooser is open for its window already: the request ends \(2\)$/);
    // No window: one a connection; another connection of the same program has its own.
    const peers: Peer[] = [];
    for (let i = 0; i < PORTAL_LIMITS.choosers - 1; i++) peers.push(await join(bus, 20));
    for (const p of peers) await open(p);
    await until(() => choosers.length === PORTAL_LIMITS.choosers, 'eight');
    const again = (await open(peers[0])).body[0] as string;
    assert.deepEqual((await response(peers[0], again)).body, [2, new Map()]);
    const ninth = await join(bus, 21);
    const r9 = (await open(ninth)).body[0] as string;
    assert.deepEqual((await response(ninth, r9)).body, [2, new Map()]);
    // Within the second of the first: one line for both, the last's reason, with the count.
    await until(() => /8 file choosers are open: the request ends \(2\) \(2 requests in the last second\)$/.test(logs.at(-1)!), 'the second\'s line', 3000);
    // One answered: room for another (once the bucket has one again).
    choosers[1].answer({ cancel: true });
    await openWhen(ninth, choosers);
    assert.equal(choosers.length, PORTAL_LIMITS.choosers + 1);
  });

  it('choosers come out of a bucket of PORTAL_LIMITS.choosers, one back each chooserMs; without one 2 at once, logged at most once a second with the count', async () => {
    const { bus, portal, choosers, logs } = chooserSetup();
    portal.attach();
    const peers: Peer[] = [];
    for (let i = 0; i <= PORTAL_LIMITS.choosers; i++) peers.push(await join(bus, 30 + i));
    // Opened and closed at once, as a program in a loop would: none stays open, the bucket empties.
    const t0 = performance.now();
    for (const p of peers.slice(0, PORTAL_LIMITS.choosers)) {
      const r = (await open(p)).body[0] as string;
      await until(() => choosers.length && !choosers.at(-1)!.closed && choosers.at(-1), 'a chooser');
      assert.equal((await p.ask(PORTAL, r, 'org.freedesktop.portal.Request', 'Close')).type, RETURN);
    }
    assert.equal(choosers.filter((c) => !c.closed).length, 0);
    const before = logs.length;
    const refused = await openWhen(peers.at(-1)!, choosers);
    const took = performance.now() - t0;
    assert.ok(refused > 0 && took >= PORTAL_LIMITS.chooserMs * 0.9, `${refused} refused in ${took} ms`);
    assert.equal(choosers.length, PORTAL_LIMITS.choosers + 1);
    // The first refusal at once; the rest of that second in one line, with their count.
    const lines = (): string[] => logs.slice(before).filter((l) => l.includes('the request ends (2)'));
    assert.match(lines()[0], /: file ask \d+: file choosers were opened too often: the request ends \(2\)$/);
    if (refused > 1) await until(() => lines().length === 2, 'the second\'s line', 3000);
    assert.ok(lines().length <= Math.ceil(took / 1000) + 1, lines().join('\n'));
    const counted = lines().slice(1).map((l) => Number(/ \((\d+) requests in the last second\)$/.exec(l)?.[1] ?? 1));
    assert.equal(counted.reduce((a, b) => a + b, 1), refused, lines().join('\n'));
  });

  it('who answers: a handler first, else the chooser; choosers open stay when a handler comes and goes, its asks end 2', async () => {
    const { bus, portal, choosers, events, tell } = chooserSetup();
    portal.attach();
    const c = await join(bus, 9);
    const d = await join(bus, 10);
    const r1 = (await open(c)).body[0] as string;
    await until(() => choosers.length === 1, 'the chooser');
    portal.watch(tell);
    const r2 = (await open(d)).body[0] as string;
    await until(() => events.length === 1, 'the handler asked');
    assert.equal(choosers.length, 1);
    assert.equal(choosers[0].closed, false);
    portal.watch(null);
    assert.deepEqual(events[1], { type: 'fileAskGone', ask: 2 });
    assert.deepEqual((await response(d, r2)).body, [2, new Map()]);
    // Back to the chooser; the first one still answers its program.
    await open(d);
    await until(() => choosers.length === 2, 'the chooser again');
    choosers[0].answer({ paths: ['/tmp/a'] });
    assert.deepEqual((await response(c, r1)).body[0], 0);
    assert.equal(events.length, 2);
  });

  it('options checked: the wrong types, past the bounds, a token taken; requests waiting are bounded', async () => {
    const { bus, portal, events, tell } = portalSetup();
    portal.attach();
    portal.watch(tell);
    const c = await join(bus);
    const invalid = async (options: [string, { sig: string; value: Value }][], what: string, title?: string) => {
      const r = await open(c, 'OpenFile', options, title);
      assert.equal(r.error, 'org.freedesktop.DBus.Error.InvalidArgs', what);
    };
    await invalid([['multiple', { sig: 's', value: 'yes' }]], 'multiple of s');
    await invalid([['handle_token', { sig: 's', value: 'a-b' }]], 'a token not of a path');
    await invalid([['filters', { sig: 'a(sa(us))', value: [['x', [[2, '*']]]] }]], 'a pattern of kind 2');
    await invalid([['current_folder', { sig: 'ay', value: new Uint8Array([0x2f, 0xff, 0]) }]], 'a folder not UTF-8');
    assert.equal((await c.ask(PORTAL, PORTAL_PATH, 'org.freedesktop.portal.FileChooser', 'OpenFile', 'ss', ['', ''])).error, 'org.freedesktop.DBus.Error.InvalidArgs');
    assert.equal(events.length, 0);
    await open(c, 'OpenFile', [['handle_token', { sig: 's', value: 'same' }]]);
    assert.equal((await open(c, 'OpenFile', [['handle_token', { sig: 's', value: 'same' }]])).error, 'org.freedesktop.DBus.Error.InvalidArgs');
    for (let i = 1; i < PORTAL_LIMITS.requests; i++) await open(c);
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.LimitsExceeded');
    assert.equal(events.length, PORTAL_LIMITS.requests);
  });

  it('Responses held back count with the requests waiting: 8 a connection, 64 in all; a rule finds its own at once', async () => {
    const { bus, portal } = portalSetup();
    portal.attach();
    // With no one to ask, each request ends at once; a client that never looks for more keeps its Responses held.
    const never = () => new Promise<void>(() => {});
    const conns: Peer[] = [];
    for (let i = 0; i < PORTAL_LIMITS.allRequests / PORTAL_LIMITS.requests + 1; i++) {
      const c = await join(bus, 100 + i);
      c.idle = never;
      conns.push(c);
    }
    const [c] = conns;
    for (let i = 0; i < PORTAL_LIMITS.requests; i++) assert.ok((await open(c)).body.length, `request ${i + 1}`);
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.LimitsExceeded', 'past 8 of one connection');
    for (const d of conns.slice(1, -1)) for (let i = 0; i < PORTAL_LIMITS.requests; i++) await open(d);
    assert.equal((await open(conns.at(-1)!)).error, 'org.freedesktop.DBus.Error.LimitsExceeded', 'past 64 of all');
    // The review's case made small: many more asked, none read; what is held stays at the bound.
    for (let i = 0; i < 2000; i++) open(conns.at(-1)!);
    await until(() => conns.at(-1)!.messages.filter((m) => m.error).length >= 2001, 'the answers');
    const held = (portal as unknown as { held: Map<unknown, unknown> }).held.size;
    assert.equal(held, PORTAL_LIMITS.allRequests);
    // A rule on a connection with nothing held: the Responses held for others are not gone through.
    const free = await join(bus, 99);
    const map = (portal as unknown as { held: Map<unknown, unknown> }).held;
    let walked = 0;
    for (const m of ['keys', 'values', 'entries', Symbol.iterator, 'forEach'] as const) {
      const f = (map as never)[m] as (...a: unknown[]) => unknown;
      (map as unknown as Record<PropertyKey, unknown>)[m] = (...a: unknown[]) => (walked++, f.apply(map, a));
    }
    await free.bus('AddMatch', 's', ["member='X'"]);
    assert.equal(walked, 0);
  });

  it('fileUri: each segment percent-encoded', () => {
    assert.equal(fileUri('/a b/#?%/ü'), 'file:///a%20b/%23%3F%25/%C3%BC');
  });
});

// The bus is a script of its own (display.bus.js, scripts/build.mjs), loaded when a process first connects to it
// (bus-gate.ts): display.js, which the kernel loads with the display, has none of it.
describe('session bus: display.js without the bus (scripts/build.mjs)', () => {
  /**
   * display.js gzipped (-9), bundled as below: 46 051 on this line merged with main (11-29, the shell's chooser answering
   * the portal, its title in windows() from the first moment); 46 937 with the windows' snapping, its preview and the
   * leaving of a snapped window by dragging merged; 47 135 with the launches that wait while their program loads, the
   * taskbar hidden under a fullscreen window and the notepad's least size merged (11-30); 47 504 with in-box shell
   * drag-and-drop (pre-drop URIs, accept MIME check, explicit shell source, path bounds and readable class Drags, 12-07);
   * rounded up to the next hundred (96 bytes headroom).
   */
  const DISPLAY_GZ = 47_600;
  it(`display.js has no code of the bus or the portal, and is at most ${DISPLAY_GZ} bytes gzipped; display.bus.js has it`, async () => {
    const { build } = await import('esbuild');
    const { gzipSync } = await import('node:zlib');
    const bundle = async (entry: string) => {
      const r = await build({ entryPoints: [entry], absWorkingDir: new URL('../..', import.meta.url).pathname, bundle: true, minify: true, format: 'iife', globalName: 'x', target: 'es2022', write: false, metafile: true, outfile: 'out.js', logLevel: 'silent' });
      const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs).filter(([, v]) => v.bytesInOutput > 0).map(([f]) => f);
      return { inputs, gz: gzipSync(r.outputFiles[0].contents, { level: 9 }).byteLength };
    };
    const bus = ['src/display/bus.ts', 'src/display/dbus-wire.ts', 'src/display/portal.ts'];
    const apps = ['src/display/apps.ts', 'src/display/desktop-entry.ts'];
    const display = await bundle('src/display/index.ts');
    for (const f of [...bus, ...apps, 'src/display/png.ts']) assert.ok(!display.inputs.includes(f), f);
    assert.ok(display.inputs.includes('src/display/bus-gate.ts'));
    assert.ok(display.gz <= DISPLAY_GZ, `display.js: ${display.gz} bytes gzipped, over ${DISPLAY_GZ}`);
    const loaded = await bundle('src/display/portal.ts');
    for (const f of bus) assert.ok(loaded.inputs.includes(f), f);
    const loadedApps = await bundle('src/display/apps.ts');
    for (const f of apps) assert.ok(loadedApps.inputs.includes(f), f);
  });
});
