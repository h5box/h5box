// The queue of connections a listening stream socket holds (src/kernel/net/socket.ts), as Linux keeps it: listen()'s
// backlog is unsigned and held to somaxconn (4096; -1 asks for the most, as Rust's UnixListener::bind does), the
// queue takes one more than the backlog, and a connect() that finds it full waits for room (a UNIX-domain one that may
// not wait: EAGAIN; TCP: EINPROGRESS, and the connection is made once there is room). The waiting connect() ends on a
// signal (EINTR; with SA_RESTART it goes on), with SO_SNDTIMEO (UNIX domain: EAGAIN), and when the listener closes
// (ECONNREFUSED). Programs in the text format, assembled here (no C toolchain needed).

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import binaryen from 'binaryen';
import type { Process } from '../../src/kernel/task.ts';
import type { WaitQueue } from '../../src/kernel/wait.ts';
import { CH_STATE, ST_REQUEST } from '../../src/shared/channel.ts';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const AF_UNIX = 1;
const AF_INET = 2;
const SOCK_NONBLOCK = 0o4000;
const SIGUSR1 = 10;
const SA_RESTART = 0x10000000;

function wat(text: string): Uint8Array {
  const m = binaryen.parseText(text);
  m.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory | binaryen.Features.MultiMemory);
  try {
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

interface Addr {
  domain: number;
  /** struct sockaddr, as a data string of the text format. */
  bytes: string;
  len: number;
}
const hex = (b: number): string => `\\${b.toString(16).padStart(2, '0')}`;
/** An abstract UNIX-domain name: nothing in the filesystem to clean up. */
const unixAddr = (name: string): Addr => ({ domain: AF_UNIX, bytes: `${hex(AF_UNIX)}${hex(0)}${hex(0)}${name}`, len: 3 + name.length });
const tcpAddr = (port: number): Addr => ({
  domain: AF_INET,
  bytes: [AF_INET, 0, port >> 8, port & 255, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0].map(hex).join(''),
  len: 16,
});

/** A program: `body` runs in _start, which then exits 0. `$put` writes a number and a space; `$text` writes data. */
function program(addr: Addr, body: string): Uint8Array {
  return wat(`(module
    (import "wali" "SYS_socket" (func $socket (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_bind" (func $bind (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_listen" (func $listen (param i32 i32) (result i64)))
    (import "wali" "SYS_connect" (func $connect (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_accept" (func $accept (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_close" (func $close (param i32) (result i64)))
    (import "wali" "SYS_read" (func $read (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_setsockopt" (func $setsockopt (param i32 i32 i32 i32 i32) (result i64)))
    (import "wali" "SYS_rt_sigaction" (func $sigaction (param i32 i32 i32 i32) (result i64)))
    (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
    (import "env" "memory" (memory 1 32768 shared))
    (table 4 funcref)
    (elem (i32.const 2) $onsig)
    (data (i32.const 1024) "${addr.bytes}")
    (data (i32.const 1100) "ready\\n")
    (data (i32.const 1110) "connecting\\n")
    (data (i32.const 1130) "acc ")
    (data (i32.const 1140) "closed ")
    (data (i32.const 1150) "\\n")
    (data (i32.const 1160) "sig ")
    (func $onsig (param i32 i32 i32) (call $text (i32.const 1160) (i32.const 4)))
    (func $text (param $p i32) (param $n i32)
      (drop (call $write (i32.const 1) (local.get $p) (local.get $n))))
    (func $put (param $v i64)
      (local $p i32) (local $neg i32) (local $u i64)
      (local.set $p (i32.const 3999))
      (i32.store8 (local.get $p) (i32.const 32))
      (local.set $neg (i64.lt_s (local.get $v) (i64.const 0)))
      (local.set $u (select (i64.sub (i64.const 0) (local.get $v)) (local.get $v) (local.get $neg)))
      (loop $digit
        (local.set $p (i32.sub (local.get $p) (i32.const 1)))
        (i32.store8 (local.get $p) (i32.add (i32.const 48) (i32.wrap_i64 (i64.rem_u (local.get $u) (i64.const 10)))))
        (local.set $u (i64.div_u (local.get $u) (i64.const 10)))
        (br_if $digit (i64.ne (local.get $u) (i64.const 0))))
      (if (local.get $neg) (then
        (local.set $p (i32.sub (local.get $p) (i32.const 1)))
        (i32.store8 (local.get $p) (i32.const 45))))
      (call $text (local.get $p) (i32.sub (i32.const 4000) (local.get $p))))
    (func (export "_start") (local $s i32) (local $c i32) (local $i i32) (local $r i64)
      ${body}
      (drop (call $exit (i32.const 0)))))`);
}

/**
 * Listens at `addr` with `backlog` and connects `fill` sockets of its own that do not wait (prints each outcome), then
 * "ready". Then one command a line on stdin: `a` accepts (prints "acc" and the descriptor), `c` closes the listener
 * (prints "closed" and the outcome), `q` exits.
 */
function server(addr: Addr, backlog: number, fill: number): Uint8Array {
  return program(
    addr,
    `(local.set $s (i32.wrap_i64 (call $socket (i32.const ${addr.domain}) (i32.const 1) (i32.const 0))))
    (call $put (call $bind (local.get $s) (i32.const 1024) (i32.const ${addr.len})))
    (call $put (call $listen (local.get $s) (i32.const ${backlog})))
    (block $filled (loop $fill
      (br_if $filled (i32.ge_u (local.get $i) (i32.const ${fill})))
      (local.set $c (i32.wrap_i64 (call $socket (i32.const ${addr.domain}) (i32.const ${1 | SOCK_NONBLOCK}) (i32.const 0))))
      (call $put (call $connect (local.get $c) (i32.const 1024) (i32.const ${addr.len})))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $fill)))
    (call $text (i32.const 1100) (i32.const 6))
    (block $end (loop $command
      (br_if $end (i64.le_s (call $read (i32.const 0) (i32.const 2048) (i32.const 64)) (i64.const 0)))
      (if (i32.eq (i32.load8_u (i32.const 2048)) (i32.const 97)) (then
        (call $text (i32.const 1130) (i32.const 4))
        (call $put (call $accept (local.get $s) (i32.const 0) (i32.const 0)))
        (call $text (i32.const 1150) (i32.const 1))))
      (if (i32.eq (i32.load8_u (i32.const 2048)) (i32.const 99)) (then
        (call $text (i32.const 1140) (i32.const 7))
        (call $put (call $close (local.get $s)))
        (call $text (i32.const 1150) (i32.const 1))))
      (br_if $end (i32.eq (i32.load8_u (i32.const 2048)) (i32.const 113)))
      (br $command)))`,
  );
}

/**
 * Prints "connecting", then calls connect() (blocking) to `addr` up to `tries` times, until one succeeds, printing
 * each outcome. `signal`: catches SIGUSR1 (with SA_RESTART or not); `timeoutMs`: SO_SNDTIMEO.
 */
function client(addr: Addr, opts: { tries?: number; signal?: 'restart' | 'interrupt'; timeoutMs?: number } = {}): Uint8Array {
  const flags = opts.signal === 'restart' ? SA_RESTART : 0;
  return program(
    addr,
    `${
      opts.signal
        ? `(i32.store (i32.const 3000) (i32.const 2))
           (i32.store (i32.const 3004) (i32.const ${flags}))
           (drop (call $sigaction (i32.const ${SIGUSR1}) (i32.const 3000) (i32.const 0) (i32.const 8)))`
        : ''
    }
    (local.set $c (i32.wrap_i64 (call $socket (i32.const ${addr.domain}) (i32.const 1) (i32.const 0))))
    ${
      opts.timeoutMs
        ? `(i64.store (i32.const 3100) (i64.const 0))
           (i64.store (i32.const 3108) (i64.const ${opts.timeoutMs * 1000}))
           (drop (call $setsockopt (local.get $c) (i32.const 1) (i32.const 21) (i32.const 3100) (i32.const 16)))`
        : ''
    }
    (call $text (i32.const 1110) (i32.const 11))
    (block $done (loop $try
      (br_if $done (i32.ge_u (local.get $i) (i32.const ${opts.tries ?? 1})))
      (local.set $r (call $connect (local.get $c) (i32.const 1024) (i32.const ${addr.len})))
      (call $put (local.get $r))
      (br_if $done (i64.eqz (local.get $r)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $try)))
    (call $text (i32.const 1150) (i32.const 1))`,
  );
}

interface Running {
  proc: Process;
  output(): string;
  send(text: string): void;
  waitFor(pattern: RegExp): Promise<void>;
  exit: Promise<number>;
}

describe('the queue of a listening stream socket, as Linux', () => {
  let t: TestKernel;
  let n = 0;
  /** What a test started: a test that failed leaves none of it to the next. */
  const started = new Set<Running>();
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  afterEach(async () => {
    for (const p of started) {
      t.kernel.sendSignal(p.proc, 9);
      await p.exit;
    }
    started.clear();
  });
  after(() => t.stop());

  /** Starts `wasm` (or the program `argv` names) on a terminal of its own. */
  async function start(wasm: Uint8Array | string[]): Promise<Running> {
    const argv = Array.isArray(wasm) ? wasm : [`/tmp/backlog-${++n}`];
    if (!Array.isArray(wasm)) t.kernel.writeFile(argv[0], wasm, 0o755);
    const tty = t.kernel.createTty();
    let raw = '';
    const decoder = new TextDecoder();
    tty.onOutput = (d) => (raw += decoder.decode(d, { stream: true }));
    // The terminal ends lines with CR LF.
    const output = (): string => raw.replace(/\r\n/g, '\n');
    const proc = await t.kernel.spawn({ path: argv[0], argv, env: { HOME: '/root', PATH: '/usr/bin:/bin' }, tty });
    let exited = false;
    const exit = t.kernel.waitExit(proc).then((status) => ((exited = true), status));
    const running: Running = {
      proc,
      output,
      send: (text) => tty.input(new TextEncoder().encode(text)),
      async waitFor(pattern) {
        for (let i = 0; !pattern.test(output()); i++) {
          assert.ok(i < 2000 && !exited, `waiting for ${pattern}; output so far: ${JSON.stringify(output())}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
      exit,
    };
    started.add(running);
    void exit.then(() => started.delete(running));
    return running;
  }

  /** Waits until `c` has said it connects and its thread sits in the kernel, 100 ms on with nothing more said: a connect() that waits. */
  async function waitsInConnect(c: Running): Promise<void> {
    await c.waitFor(/connecting\n/);
    const said = c.output();
    const task = t.kernel.tasks.get(c.proc.pid);
    const hdr = task?.server?.channel.hdr;
    for (let i = 0; !hdr || Atomics.load(hdr, CH_STATE) !== ST_REQUEST || i < 20; i++) {
      assert.ok(hdr && i < 2000 && c.output() === said, `the connect() does not wait; output: ${JSON.stringify(c.output())}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(c.output(), said, 'the connect() does not wait');
  }

  /** Ends `s` (a server) and waits for it and `others` to exit; then no socket of theirs is left in the kernel. */
  async function finish(sockets: number, s: Running, ...others: Running[]): Promise<void> {
    s.send('q\r');
    for (const p of [s, ...others]) assert.equal(await p.exit, 0, p.output());
    assert.equal(t.kernel.net.sockets.size, sockets, 'sockets left behind');
  }

  for (const [kind, addr] of [
    ['UNIX domain', unixAddr('backlog-many')],
    ['TCP', tcpAddr(7301)],
  ] as const) {
    it(`${kind}: listen(-1) takes the most (somaxconn), not one`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(addr, -1, 300));
      await s.waitFor(/ready\n/);
      assert.equal(s.output(), `0 0 ${'0 '.repeat(300)}ready\n`);
      await finish(sockets, s);
    });
  }

  it('UNIX domain: listen(N) queues N + 1; one more that may not wait: EAGAIN; listen(0) queues one', async () => {
    const sockets = t.kernel.net.sockets.size;
    const s = await start(server(unixAddr('backlog-two'), 2, 5));
    await s.waitFor(/ready\n/);
    assert.equal(s.output(), '0 0 0 0 0 -11 -11 ready\n');
    await finish(sockets, s);
    const z = await start(server(unixAddr('backlog-zero'), 0, 2));
    await z.waitFor(/ready\n/);
    assert.equal(z.output(), '0 0 0 -11 ready\n');
    await finish(sockets, z);
  });

  it('TCP: listen(N) queues N + 1; one more that may not wait: EINPROGRESS, and it is made once there is room', async () => {
    const sockets = t.kernel.net.sockets.size;
    const s = await start(server(tcpAddr(7302), 2, 4));
    await s.waitFor(/ready\n/);
    assert.equal(s.output(), '0 0 0 0 0 -115 ready\n');
    // Four accepts: the fourth is the connection that waited (an accept() that found none would wait).
    for (let i = 1; i <= 4; i++) {
      s.send('a\r');
      await s.waitFor(new RegExp(`(acc \\d+ \\n[^]*){${i}}`));
    }
    assert.doesNotMatch(s.output(), /acc -/);
    await finish(sockets, s);
  });

  for (const [kind, name, port] of [
    ['UNIX domain', 'backlog-wait', 7303],
    ['TCP', '', 7303],
  ] as const) {
    const at = (): Addr => (name ? unixAddr(name) : tcpAddr(port));

    it(`${kind}: a connect() that finds the queue full waits until the server accepts one`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(at(), 0, 1));
      await s.waitFor(/ready\n/);
      const c = await start(client(at()));
      await waitsInConnect(c);
      s.send('a\r');
      await c.waitFor(/connecting\n0 \n/);
      // The server writes "acc", the descriptor and the newline apart: typing before the line is out echoes into it.
      await s.waitFor(/acc \d+ \n/);
      // The one that waited is the next to accept.
      s.send('a\r');
      await s.waitFor(/acc \d+ \n[^]*acc \d+ \n/);
      assert.doesNotMatch(s.output(), /acc -/);
      await finish(sockets, s, c);
    });

    it(`${kind}: a signal ends the wait (EINTR); the next connect() waits on, and succeeds`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(at(), 0, 1));
      await s.waitFor(/ready\n/);
      const c = await start(client(at(), { signal: 'interrupt', tries: 2 }));
      await waitsInConnect(c);
      t.kernel.sendSignal(c.proc, SIGUSR1);
      await c.waitFor(/connecting\nsig -4 $/);
      await waitsInConnect(c);
      s.send('a\r');
      await c.waitFor(/connecting\nsig -4 0 \n/);
      await finish(sockets, s, c);
    });

    it(`${kind}: with SA_RESTART the connect() goes on waiting after the handler`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(at(), 0, 1));
      await s.waitFor(/ready\n/);
      const c = await start(client(at(), { signal: 'restart' }));
      await waitsInConnect(c);
      t.kernel.sendSignal(c.proc, SIGUSR1);
      await c.waitFor(/connecting\nsig $/);
      await waitsInConnect(c);
      s.send('a\r');
      await c.waitFor(/connecting\nsig 0 \n/);
      await finish(sockets, s, c);
    });

    it(`${kind}: the listener closes while a connect() waits: ECONNREFUSED`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(at(), 0, 1));
      await s.waitFor(/ready\n/);
      const c = await start(client(at(), { tries: 2 }));
      await waitsInConnect(c);
      s.send('c\r');
      await s.waitFor(/closed 0 \n/);
      await c.waitFor(/connecting\n-111 -111 \n/);
      await finish(sockets, s, c);
    });

    it(`${kind}: a connect() that waits ends with its process`, async () => {
      const sockets = t.kernel.net.sockets.size;
      const s = await start(server(at(), 0, 1));
      await s.waitFor(/ready\n/);
      const c = await start(client(at()));
      await waitsInConnect(c);
      t.kernel.sendSignal(c.proc, 9);
      assert.equal(await c.exit, 9);
      const listener = name ? t.kernel.net.abstractUnix.get(`\0${name}`) : t.kernel.net.tcp.receiver(port, 0);
      assert.equal((listener as unknown as { roomWait: WaitQueue | null }).roomWait?.size ?? 0, 0, 'a waiter left behind');
      // The queue is as it was (full), and the next to wait gets the room an accept makes.
      const late = await start(client(at()));
      await waitsInConnect(late);
      s.send('a\r');
      await late.waitFor(/connecting\n0 \n/);
      await s.waitFor(/acc \d+ \n/);
      s.send('a\r');
      await s.waitFor(/acc \d+ \n[^]*acc \d+ \n/);
      assert.doesNotMatch(s.output(), /acc -/);
      await finish(sockets, s, late);
    });
  }

  it('UNIX domain: SO_SNDTIMEO ends the wait: EAGAIN', async () => {
    const sockets = t.kernel.net.sockets.size;
    const s = await start(server(unixAddr('backlog-timeout'), 0, 1));
    await s.waitFor(/ready\n/);
    const began = performance.now();
    const c = await start(client(unixAddr('backlog-timeout'), { timeoutMs: 100, tries: 2 }));
    await c.waitFor(/connecting\n-11 -11 \n/);
    assert.ok(performance.now() - began >= 190, 'it waited the time, twice');
    await finish(sockets, s, c);
  });

  it('the host connects to a port whose queue is full: it is queued all the same (the page does not wait)', async () => {
    const sockets = t.kernel.net.sockets.size;
    const s = await start(server(tcpAddr(7304), 0, 1));
    await s.waitFor(/ready\n/);
    const conns = [t.kernel.net.connectFromHost(7304), t.kernel.net.connectFromHost(7304)];
    assert.ok(conns.every(Boolean), 'the host is refused');
    for (let i = 1; i <= 3; i++) {
      s.send('a\r');
      await s.waitFor(new RegExp(`(acc \\d+ \\n[^]*){${i}}`));
    }
    assert.doesNotMatch(s.output(), /acc -/);
    for (const conn of conns) conn!.closeFromHost();
    await finish(sockets, s);
    assert.equal(t.kernel.net.connectFromHost(7304), null, 'nothing listens there now');
  });

  const skipNode = !hasNode() && 'needs demo/apps/node.jsexe';
  it('Node.js: to a full queue, UNIX domain: EAGAIN in the callback, as libuv reports it; TCP: waits', { skip: skipNode }, async () => {
    const sockets = t.kernel.net.sockets.size;
    const path = '/tmp/backlog-node.sock';
    const unix: Addr = { domain: AF_UNIX, bytes: `${hex(AF_UNIX)}${hex(0)}${path}${hex(0)}`, len: 3 + path.length };
    const us = await start(server(unix, 0, 1));
    const ts = await start(server(tcpAddr(7305), 0, 1));
    await us.waitFor(/ready\n/);
    await ts.waitFor(/ready\n/);
    t.kernel.writeFile(
      '/tmp/backlog-node.cjs',
      `const net = require('net');
      const u = net.connect(${JSON.stringify(path)});
      console.log('unix: destroyed at once:', u.destroyed);
      u.on('error', (e) => {
        console.log('unix:', e.code, e.syscall);
        const c = net.connect(7305, '127.0.0.1', () => (console.log('tcp: connected'), c.destroy()));
        c.on('error', (e) => console.log('tcp:', e.code));
        setTimeout(() => console.log('tcp: waiting'), 100);
      });`,
      0o644,
    );
    const node = await start(['/usr/bin/node', '/tmp/backlog-node.cjs']);
    await node.waitFor(/tcp: waiting\n/);
    assert.equal(node.output(), 'unix: destroyed at once: false\nunix: EAGAIN connect\ntcp: waiting\n');
    ts.send('a\r');
    await node.waitFor(/tcp: connected\n/);
    assert.equal(await node.exit, 0, node.output());
    us.send('q\r');
    await finish(sockets, ts, us);
  });
});
