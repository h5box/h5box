// Host commands without a kernel running: the records of /dev/hostcmd
// (src/kernel/hostcmd.ts) as the stub writes and reads them, the bounds on
// both directions, the end of a call, the limit on calls in progress; and the
// embedder's side (src/api/hostcmd.ts) against a fake kernel link: what a
// handler's result becomes, a throw, output in pieces and in order, stdin
// read only when asked, an aborted call.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HostCommandHost, type HostCommands as Commands } from '../../src/api/hostcmd.ts';
import type { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { DEV_HOSTCMD, HIGH_WATER, HostCommands, MAX_DATA, type HostCommandEvent } from '../../src/kernel/hostcmd.ts';
import type { Kernel } from '../../src/kernel/kernel.ts';
import type { ServiceEvent } from '../../src/kernel/service.ts';
import type { Task } from '../../src/kernel/task.ts';
import { O_RDWR } from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

// --- the device ------------------------------------------------------------------------

function record(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.byteLength);
  const v = new DataView(out.buffer);
  v.setUint32(0, type, true);
  v.setUint32(4, body.byteLength, true);
  out.set(body, 8);
  return out;
}

function callRecord(argv: string[], env: string[] = [], tty = 0): Uint8Array {
  const strings = [...argv, ...env].map((s) => enc.encode(s + '\0'));
  const head = new Uint8Array(12);
  const v = new DataView(head.buffer);
  v.setUint32(0, argv.length, true);
  v.setUint32(4, env.length, true);
  v.setUint32(8, tty, true);
  const body = new Uint8Array(12 + strings.reduce((n, s) => n + s.byteLength, 0));
  body.set(head);
  let at = 12;
  for (const s of strings) {
    body.set(s, at);
    at += s.byteLength;
  }
  return record(1, body);
}

function parse(rec: Uint8Array): { type: number; data: Uint8Array } {
  const v = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  assert.equal(v.getUint32(4, true), rec.byteLength - 8);
  return { type: v.getUint32(0, true), data: rec.subarray(8) };
}

const u32 = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset).getUint32(0, true);

function device(names = ['hello']) {
  const devices = new Map<number, (inode: unknown, flags: number, task: Task | null) => File>();
  const k = {
    devfs: { root: { mknod() {} } },
    devices,
    hostCred: {},
    cwdString: () => '/work',
  } as unknown as Kernel;
  const events: HostCommandEvent[] = [];
  const cmds = new HostCommands(k, (e) => events.push(e));
  // Registering needs the filesystem; the protocol only needs the names.
  cmds.has = (name: string) => names.includes(name);
  const proc = { pid: 7, childGroup: null, group: { id: -3, helper: false }, state: 'running', exitStatus: 0 };
  const task = { proc, waiter: null, hasInterruptingSignal: () => false } as unknown as Task;
  const open = () => {
    const f = devices.get(DEV_HOSTCMD)!(null, O_RDWR, task) as File & {
      pageWrite(fd: number, data: Uint8Array): Promise<void>;
      pageRead(max: number): Promise<Uint8Array>;
      pageExit(status: number): void;
      id: number;
    };
    f.ref();
    return f;
  };
  return { cmds, events, proc, task, open };
}

const read = async (f: File, task: Task, len = 8 + MAX_DATA) => parse(await f.read(task, len));
const errno = (code: number) => (err: unknown) => err instanceof KError && err.errno === code;

describe('/dev/hostcmd', () => {
  it('takes a CALL written in parts and tells the embedder: argv, environment, cwd, pid, command, terminals', () => {
    const { events, task, open } = device();
    const f = open();
    const rec = callRecord(['hello', 'a b', ''], ['X=1', 'EMPTY='], 0b101);
    for (const b of rec) assert.equal(f.write(task, Uint8Array.of(b)), 1);
    assert.deepEqual(events, [
      {
        type: 'hostcmd',
        id: 1,
        name: 'hello',
        argv: ['hello', 'a b', ''],
        env: ['X=1', 'EMPTY='],
        cwd: '/work',
        pid: 7,
        cmd: -3,
        tty: { stdin: true, stdout: false, stderr: true },
      },
    ]);
  });

  it('refuses what is not the protocol', async () => {
    const { task, open } = device();
    const f = open();
    await assert.rejects(Promise.resolve().then(() => f.read(task, 100)), errno(E.INVAL), 'a read before the call');
    assert.throws(() => f.write(task, callRecord(['nosuch'])), errno(E.NOENT), 'a name not registered');
    assert.throws(() => f.write(task, record(2, enc.encode('x'))), errno(E.INVAL), 'stdin nobody asked for');
    assert.throws(() => f.write(task, record(1, new Uint8Array(4))), errno(E.INVAL), 'a short call');
    const big = new Uint8Array(8);
    new DataView(big.buffer).setUint32(0, 2, true);
    new DataView(big.buffer).setUint32(4, MAX_DATA + 1, true);
    assert.throws(() => f.write(task, big), errno(E.INVAL), 'a record over 64 KiB');
    f.write(task, callRecord(['hello']));
    assert.throws(() => f.write(task, callRecord(['hello'])), errno(E.INVAL), 'a second call');
    void f.pageWrite(1, new Uint8Array(100));
    await assert.rejects(Promise.resolve().then(() => f.read(task, 50)), errno(E.INVAL), 'a buffer too small for the record');
  });

  it('joins small output in a row, splits large output, and waits above the high water mark', async () => {
    const { task, open } = device();
    const f = open();
    f.write(task, callRecord(['hello']));
    await f.pageWrite(1, enc.encode('a'));
    await f.pageWrite(1, enc.encode('b'));
    await f.pageWrite(2, enc.encode('c'));
    await f.pageWrite(1, enc.encode('d'));
    assert.deepEqual(
      await Promise.all([read(f, task), read(f, task), read(f, task)]).then((rs) => rs.map((r) => [r.type, dec.decode(r.data)])),
      [
        [2, 'ab'],
        [3, 'c'],
        [2, 'd'],
      ],
    );
    let room = false;
    const waiting = f.pageWrite(1, new Uint8Array(HIGH_WATER + MAX_DATA + 10)).then(() => (room = true));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(room, false, 'waits while the program has not taken it');
    const sizes: number[] = [];
    while (!room) {
      sizes.push((await read(f, task)).data.byteLength);
      await new Promise((r) => setImmediate(r));
    }
    await waiting;
    assert.ok(sizes.every((n) => n <= MAX_DATA));
    assert.ok(sizes.reduce((a, b) => a + b, 0) >= MAX_DATA + 10, 'room once enough was taken');
  });

  it('asks for stdin only when the embedder reads it; an empty answer is its end', async () => {
    const { task, open } = device();
    const f = open();
    f.write(task, callRecord(['hello']));
    const got = f.pageRead(100);
    assert.throws(() => f.pageRead(100), errno(E.BUSY), 'one read at a time');
    const ask = await read(f, task);
    assert.equal(ask.type, 1);
    assert.equal(u32(ask.data), 100);
    f.write(task, record(2, enc.encode('typed')));
    assert.equal(dec.decode(await got), 'typed');
    const end = f.pageRead(1 << 30);
    assert.equal(u32((await read(f, task)).data), MAX_DATA, 'at most 64 KiB a read');
    f.write(task, record(2, new Uint8Array(0)));
    assert.equal((await end).byteLength, 0);
    assert.equal((await f.pageRead(10)).byteLength, 0, 'at its end no more is asked for');
    assert.equal(f.poll() & 1, 0);
  });

  it('sends EXIT after the output; the embedder is done and the call no longer counts', async () => {
    const { cmds, events, task, open } = device();
    const f = open();
    f.write(task, callRecord(['hello']));
    assert.equal(cmds.running, 1);
    await f.pageWrite(1, enc.encode('out'));
    const pending = f.pageRead(10);
    f.pageExit(258);
    await assert.rejects(pending, errno(E.CANCELED), 'a read the handler left behind');
    assert.equal(cmds.running, 0);
    assert.throws(() => f.pageExit(0), errno(E.CANCELED));
    assert.equal((await read(f, task)).type, 2);
    assert.equal((await read(f, task)).type, 1, 'the READ asked for before');
    const exit = await read(f, task);
    assert.deepEqual([exit.type, u32(exit.data)], [4, 2]);
    assert.equal((await f.read(task, 100)).byteLength, 0, 'then end of file');
    f.unref();
    assert.equal(events.length, 1, 'no end event for a call that was answered');
  });

  it('closed before the answer: the embedder hears how the process ended, its waits are refused', async () => {
    const { events, proc, task, open } = device();
    const f = open();
    f.write(task, callRecord(['hello']));
    const reading = f.pageRead(10);
    const writing = f.pageWrite(1, new Uint8Array(HIGH_WATER + 1));
    Object.assign(proc, { state: 'zombie', exitStatus: 2 });
    f.unref();
    await assert.rejects(reading, errno(E.CANCELED));
    await assert.rejects(writing, errno(E.CANCELED));
    assert.deepEqual(events[1], { type: 'hostcmd-end', id: 1, reason: 'hello ended before its handler did: killed by SIGINT' });
    assert.throws(() => f.pageWrite(1, enc.encode('late')), errno(E.CANCELED));
  });

  it('allows maxCalls calls in progress; one more fails with EAGAIN', () => {
    const { cmds, task, open } = device();
    cmds.maxCalls = 2;
    const a = open();
    const b = open();
    a.write(task, callRecord(['hello']));
    b.write(task, callRecord(['hello']));
    const c = open();
    assert.throws(() => c.write(task, callRecord(['hello'])), errno(E.AGAIN));
    a.pageExit(0);
    c.write(task, callRecord(['hello']));
    assert.equal(cmds.running, 2);
    b.unref();
    assert.equal(cmds.running, 1);
  });
});

// --- the embedder's side ---------------------------------------------------------------------

/** A kernel link that records the host command calls and answers stdin reads from `stdin`. */
function fakeLink(stdin: Uint8Array[] = []) {
  const calls: [string, ...unknown[]][] = [];
  let listener: (e: ServiceEvent) => void = () => {};
  let ended = false;
  const link: KernelLink = {
    async call<T>(method: string, ...args: unknown[]): Promise<T> {
      calls.push([method, ...args]);
      if (ended && method.startsWith('hostCommand') && method !== 'hostCommandRegister') {
        throw Object.assign(new Error('the call has ended'), { name: 'H5BoxError', code: 'ECANCELED', errno: 125 });
      }
      if (method === 'hostCommandRead') return (stdin.shift() ?? new Uint8Array(0)) as T;
      if (method === 'hostCommandRegister') return (args[0] !== 'taken') as T;
      return undefined as T;
    },
    onEvent: (l) => void (listener = l),
    close: async () => {},
  };
  return { link, calls, emit: (e: ServiceEvent) => listener(e), end: () => (ended = true) };
}

function callEvent(name: string, id = 1): HostCommandEvent {
  return { type: 'hostcmd', id, name, argv: [name, 'x'], env: ['A=1', 'B=2=3'], cwd: '/', pid: 9, cmd: 9, tty: { stdin: false, stdout: true, stderr: false } };
}

async function run(commands: Commands, stdin: Uint8Array[] = [], name = Object.keys(commands)[0]) {
  const { link, calls } = fakeLink(stdin);
  const host = new HostCommandHost(link, {} as H5Box);
  await host.boot(commands);
  calls.length = 0;
  host.event(callEvent(name));
  // The call runs to its exit.
  for (let i = 0; i < 100 && !calls.some(([m]) => m === 'hostCommandExit'); i++) await new Promise((r) => setImmediate(r));
  const out = calls.map(([m, id, a, b]) => (m === 'hostCommandWrite' ? [m, a, dec.decode(b as Uint8Array)] : [m, a]));
  return out;
}

describe('host command handlers', () => {
  it('turn what the handler returns into output and an exit code', async () => {
    assert.deepEqual(await run({ c: () => {} }), [['hostCommandExit', 0]]);
    assert.deepEqual(await run({ c: () => 300 }), [['hostCommandExit', 44]]);
    assert.deepEqual(await run({ c: () => 1.5 }), [['hostCommandExit', 1]]);
    assert.deepEqual(await run({ c: async () => 'text' }), [['hostCommandWrite', 1, 'text'], ['hostCommandExit', 0]]);
    assert.deepEqual(await run({ c: () => enc.encode('bytes') }), [['hostCommandWrite', 1, 'bytes'], ['hostCommandExit', 0]]);
    assert.deepEqual(await run({ c: { run: () => ({ stdout: 'o', stderr: 'e', exitCode: 3 }) } }), [
      ['hostCommandWrite', 1, 'o'],
      ['hostCommandWrite', 2, 'e'],
      ['hostCommandExit', 3],
    ]);
  });

  it('write a throw to stderr and exit 1 (or the error\'s exitCode)', async () => {
    assert.deepEqual(await run({ c: () => { throw new Error('bad input'); } }), [['hostCommandWrite', 2, 'c: bad input\n'], ['hostCommandExit', 1]]);
    assert.deepEqual(await run({ c: async () => Promise.reject(Object.assign(new Error('usage'), { exitCode: 2 })) }), [
      ['hostCommandWrite', 2, 'c: usage\n'],
      ['hostCommandExit', 2],
    ]);
    // A call for a name this side does not know (unregistered meanwhile).
    assert.deepEqual(await run({ c: () => 0 }, [], 'gone'), [['hostCommandWrite', 2, 'gone: the application has no handler for it (any more)\n'], ['hostCommandExit', 127]]);
  });

  it('get the call: argv, environment, terminals', async () => {
    let seen: unknown;
    await run({ c: (ctx) => void (seen = [ctx.name, ctx.argv, { ...ctx.env }, ctx.cwd, ctx.pid, ctx.cmd, ctx.stdin.isTTY, ctx.stdout.isTTY, ctx.stderr.isTTY]) });
    assert.deepEqual(seen, ['c', ['c', 'x'], { A: '1', B: '2=3' }, '/', 9, 9, false, true, false]);
    // Whatever the box names its variables, they are its variables: no prototype to shadow or reach (X3).
    const odd = { type: 'hostcmd', id: 1, name: 'c', argv: ['c'], env: ['__proto__=p', 'constructor=c', 'toString=t'], cwd: '/', pid: 9, cmd: 9, tty: { stdin: false, stdout: false, stderr: false } } as const;
    const { link } = fakeLink([]);
    const host = new HostCommandHost(link, {} as H5Box);
    let env: Record<string, string> | null = null;
    await host.boot({ c: (ctx) => void (env = ctx.env) });
    host.event({ ...odd, argv: [...odd.argv], env: [...odd.env], tty: { ...odd.tty } });
    for (let i = 0; i < 100 && !env; i++) await new Promise((r) => setImmediate(r));
    assert.equal(Object.getPrototypeOf(env), null);
    assert.deepEqual(Object.entries(env!), [['__proto__', 'p'], ['constructor', 'c'], ['toString', 't']]);
  });

  it('write in order and in pieces of 64 KiB, everything before the exit', async () => {
    const out = await run({
      c: (ctx) => {
        void ctx.stdout.write('1');
        void ctx.stderr.write('2');
        void ctx.stdout.write('x'.repeat(MAX_DATA + 1));
        return 'end';
      },
    });
    assert.deepEqual(
      out.map(([m, fd, d]) => [m, fd, typeof d === 'string' ? d.length : d]),
      [
        ['hostCommandWrite', 1, 1],
        ['hostCommandWrite', 2, 1],
        ['hostCommandWrite', 1, MAX_DATA],
        ['hostCommandWrite', 1, 1],
        ['hostCommandWrite', 1, 3],
        ['hostCommandExit', 0, undefined],
      ],
    );
  });

  it('read stdin only when asked, to its end', async () => {
    assert.deepEqual(await run({ c: () => 0 }, [enc.encode('never')]), [['hostCommandExit', 0]]);
    assert.deepEqual(await run({ c: async (ctx) => (await ctx.stdin.text()).toUpperCase() }, [enc.encode('ab'), enc.encode('c')]), [
      ['hostCommandRead', MAX_DATA],
      ['hostCommandRead', MAX_DATA],
      ['hostCommandRead', MAX_DATA],
      ['hostCommandWrite', 1, 'ABC'],
      ['hostCommandExit', 0],
    ]);
    const chunks: string[] = [];
    await run(
      {
        c: async (ctx) => {
          const reader = ctx.stdin.readable.getReader();
          chunks.push(dec.decode((await reader.read()).value));
        },
      },
      [enc.encode('one'), enc.encode('two')],
    );
    assert.deepEqual(chunks, ['one'], 'a stream reads as it is pulled');
  });

  it('abort a call whose process ended: writes refused, the result ignored', async () => {
    const { link, calls, emit, end } = fakeLink();
    const host = new HostCommandHost(link, {} as H5Box);
    let finish!: () => void;
    let signal!: AbortSignal;
    let late: Promise<void> | null = null;
    await host.register('c', (ctx) => {
      signal = ctx.signal;
      return new Promise<string>((resolve) => (finish = () => {
        late = ctx.stdout.write('late');
        resolve('ignored');
      }));
    });
    host.event(callEvent('c'));
    await new Promise((r) => setImmediate(r));
    end();
    host.event({ type: 'hostcmd-end', id: 1, reason: 'c ended before its handler did: killed by SIGINT' });
    await new Promise((r) => setImmediate(r));
    assert.equal(signal.aborted, true);
    assert.equal((signal.reason as Error).message, 'c ended before its handler did: killed by SIGINT');
    assert.equal((signal.reason as { code: string }).code, 'ECANCELED');
    finish();
    await assert.rejects(late!, (err: Error) => err === signal.reason);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.filter(([m]) => m !== 'hostCommandRegister'), [], 'nothing more is sent');
  });

  it('leave no unhandled rejection when the call ended before the result went out', async () => {
    const { link, calls, end } = fakeLink();
    const host = new HostCommandHost(link, {} as H5Box);
    await host.boot({ c: () => 'result', d: () => { throw new Error('late'); } });
    end(); // the kernel refuses: the process is gone, its end event not here yet
    host.event(callEvent('c', 1));
    host.event(callEvent('d', 2));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.filter(([m]) => m !== 'hostCommandRegister').map(([m]) => m), ['hostCommandWrite', 'hostCommandWrite', 'hostCommandExit', 'hostCommandExit']);
  });

  it('keep the old handler when registering again fails; skip at boot a name that is taken', async () => {
    const { link } = fakeLink();
    const host = new HostCommandHost(link, {} as H5Box);
    await host.boot({ ok: () => 0, taken: () => 0 });
    assert.deepEqual(host.list(), [{ name: 'ok' }]);
    await host.register('ok', { run: () => 1, description: 'Says ok.' });
    assert.deepEqual(host.list(), [{ name: 'ok', description: 'Says ok.' }]);
    assert.throws(() => host.boot({ 'bad/name': () => 0 }), /not a valid command name/);
    await assert.rejects(host.register('-x', () => 0), /not a valid command name/);
  });
});
