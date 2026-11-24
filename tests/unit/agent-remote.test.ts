// The remote agent tools' protocol (src/agent/remote): frames, sizes,
// base64 and errors on the wire; a channel cutting large messages into
// parts and keeping streams within their credit; the handshake (credential,
// versions, silence); cancelling and timing out calls; a box coming back
// after its connection dropped, or replaced by another; boxes added and
// removed. The page serves a stand-in toolkit here: no box is booted.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { H5BoxError } from '../../src/api/link.ts';
import { Channel, InStream, OutStream } from '../../src/agent/remote/channel.ts';
import { ToolkitHub, type RemoteToolkit } from '../../src/agent/remote/client.ts';
import {
  CLOSE,
  DATA,
  DEFAULT_LIMITS,
  PART,
  PROTOCOL,
  RemoteError,
  decodeFrame,
  encodeFrame,
  fromBase64,
  fromWire,
  toBase64,
  toWire,
  utf8Length,
  type Message,
} from '../../src/agent/remote/protocol.ts';
import { serveToolkit, type ToolkitServer } from '../../src/agent/remote/serve.ts';
import { memoryTransports, type Transport } from '../../src/agent/remote/transport.ts';
import { ToolError } from '../../src/agent/text.ts';
import type { AgentToolkit } from '../../src/agent/toolkit.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until `fn()` is true. */
async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const t0 = performance.now();
  while (!fn()) {
    if (performance.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(5);
  }
}

/** A toolkit's stand-in: exec echoes or waits for its signal; files.info hangs; files.read fails. */
function standIn(log: string[] = []): AgentToolkit {
  const kit = {
    options: {},
    box: {},
    exec: async (command: string, o: { signal?: AbortSignal; onStdout?: (d: Uint8Array) => void; timeoutMs?: number }) => {
      log.push(`exec ${command}`);
      if (command === 'wait') {
        await new Promise<void>((resolve) => o.signal?.addEventListener('abort', () => resolve()));
        return { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, truncated: false, pid: 2, durationMs: 1 };
      }
      if (command === 'stream') for (let i = 0; i < 3; i++) o.onStdout?.(new TextEncoder().encode(`line ${i}\n`));
      if (command === 'big') return { stdout: 'x'.repeat(300_000), stderr: '', exitCode: 0 };
      return { stdout: `ran ${command}\n`, stderr: '', exitCode: 0, signal: null, timedOut: false, aborted: false, truncated: false, pid: 2, durationMs: 1 };
    },
    files: {
      resolve: async (p: string) => (p.startsWith('/') ? p : `/root/${p}`),
      info: () => new Promise(() => {}),
      read: async (p: string) => {
        throw new ToolError(`${p}: no such file or directory`);
      },
      list: async () => {
        throw new H5BoxError('no access', 13);
      },
    },
    jobs: {},
    shell: async () => ({}),
    close: async () => void log.push('close'),
    checkpoint: async () => (log.push('snapshot.take'), { id: 1, time: 0, inodes: 9, recorded: 9, bytes: 0, ms: 1 }),
    rollback: async (id: number, o: { processes?: string }) => (log.push(`snapshot.restore ${id} ${o.processes}`), { changed: 2, killed: [], ms: 1 }),
    dropCheckpoint: async (id: number) => void log.push(`snapshot.drop ${id}`),
    checkpoints: async () => (log.push('snapshot.list'), []),
  };
  return kit as unknown as AgentToolkit;
}

/** A hub and a page serving `kit` to it over memory transports (a new pair at each connection). */
function setup(options: { kit?: AgentToolkit; credential?: string; hub?: Partial<ConstructorParameters<typeof ToolkitHub>[0]>; serve?: Parameters<typeof serveToolkit>[2] } = {}) {
  const hub = new ToolkitHub({ authenticate: (c) => (c === 'good' ? 'run-1' : false), ...options.hub });
  const ends: Transport[] = [];
  const accepted: Promise<string>[] = [];
  const connect = () => {
    const [page, server] = memoryTransports();
    ends.push(server);
    accepted.push(hub.accept(server));
    accepted[accepted.length - 1].catch(() => {});
    return page;
  };
  const kit = options.kit ?? standIn();
  const page = serveToolkit(kit, connect, { credential: options.credential ?? 'good', ...options.serve });
  return { hub, page, ends, accepted, kit };
}

describe('wire format', () => {
  it('encodes binary frames with a 6-byte header', () => {
    const f = encodeFrame(DATA, 0xfffffffe, true, new Uint8Array([1, 2, 3]));
    assert.deepEqual([...f], [2, 1, 0xfe, 0xff, 0xff, 0xff, 1, 2, 3]);
    const d = decodeFrame(f);
    assert.deepEqual({ ...d, payload: [...d.payload] }, { kind: DATA, id: 0xfffffffe, end: true, payload: [1, 2, 3] });
    assert.equal(decodeFrame(encodeFrame(PART, 7, false, new Uint8Array(0))).end, false);
    assert.throws(() => decodeFrame(new Uint8Array([1, 0, 0])), /shorter than its header/);
    assert.throws(() => decodeFrame(new Uint8Array([9, 0, 0, 0, 0, 0])), /unknown binary frame kind 9/);
  });

  it('counts UTF-8 bytes as an encoder does', () => {
    for (const s of ['', 'abc', 'é', '€uro', '𝄞 clef', 'x'.repeat(1000) + '中文'.repeat(50)]) assert.equal(utf8Length(s), new TextEncoder().encode(s).byteLength, s);
  });

  it('carries every byte value in base64, also beyond one call to fromCharCode', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) & 255);
    const text = toBase64(bytes);
    assert.equal(text, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(fromBase64(text), bytes);
  });

  it('keeps the kind of an error across the wire', () => {
    const tool = fromWire(toWire(new ToolError('no match')));
    assert.ok(tool instanceof ToolError);
    assert.equal(tool.message, 'no match');
    const box = fromWire(toWire(new H5BoxError('gone', 2)));
    assert.ok(box instanceof H5BoxError);
    assert.deepEqual([(box as H5BoxError).code, (box as H5BoxError).errno], ['ENOENT', 2]);
    const remote = fromWire(toWire(new RemoteError('busy', 'too many')));
    assert.deepEqual([remote.name, (remote as RemoteError).code], ['RemoteError', 'busy']);
    assert.deepEqual(toWire(new TypeError('oops')), { kind: 'remote', code: 'internal', message: 'oops' });
  });
});

describe('channel', () => {
  function pair(limits = { frame: 4096, message: 1 << 20, credit: 4 }) {
    const [a, b] = memoryTransports();
    const got: { a: Message[]; b: Message[]; data: [number, number, boolean][]; closed: [string, number, string][] } = { a: [], b: [], data: [], closed: [] };
    const ca = new Channel(a, { message: (m) => got.a.push(m), data: () => {}, closed: (c, r) => got.closed.push(['a', c, r]) });
    const cb = new Channel(b, { message: (m) => got.b.push(m), data: (id, c, end) => got.data.push([id, c.byteLength, end]), closed: (c, r) => got.closed.push(['b', c, r]) });
    for (const c of [ca, cb]) {
      c.local = limits;
      c.peer = limits;
    }
    return { ca, cb, got };
  }

  it('sends a message larger than a frame as parts, between which small ones pass', async () => {
    const { ca, got } = pair();
    const big = { t: 'result', id: 1, value: 'é'.repeat(50_000) } as const;
    const sent = ca.send(big);
    ca.sendNow({ t: 'cancel', id: 2 });
    await sent;
    await until(() => got.b.length === 2);
    assert.deepEqual(got.b[0], { t: 'cancel', id: 2 });
    assert.deepEqual(got.b[1], big);
  });

  it('refuses to send a message over the other side\'s limit, and closes on receiving one', async () => {
    const { ca, cb, got } = pair();
    await assert.rejects(ca.send({ t: 'result', id: 1, value: 'x'.repeat(2 << 20) }), { code: 'too_large' });
    cb.local = { ...cb.local, message: 10_000 };
    await ca.send({ t: 'result', id: 1, value: 'x'.repeat(20_000) });
    await until(() => got.closed.length === 2);
    assert.deepEqual(got.closed.find((c) => c[0] === 'b'), ['b', CLOSE.PROTOCOL, 'a message over 10000 bytes']);
  });

  it('closes on a frame over the limit, and on binary frames before the handshake', async () => {
    const { ca, got } = pair({ frame: 4096, message: 1 << 20, credit: 4 });
    ca.peer = { ...ca.peer, frame: 100_000 };
    ca.sendNow({ t: 'result', id: 1, value: 'y'.repeat(5000) });
    await until(() => got.closed.length === 2);
    assert.equal(got.closed[0][2], 'a frame over 4096 bytes');
    const [a, b] = memoryTransports();
    const closed: number[] = [];
    new Channel(b, { message: () => {}, data: () => {}, closed: (c) => closed.push(c) });
    a.send(encodeFrame(DATA, 1, true, new Uint8Array(1)));
    await until(() => closed.length === 1);
    assert.equal(closed[0], CLOSE.PROTOCOL);
  });

  it('keeps a stream within its credit and gives credit back as chunks are taken', async () => {
    const [a, b] = memoryTransports();
    let input: InStream | null = null;
    let out: OutStream | null = null;
    let most = 0;
    const ca = new Channel(a, { message: (m) => m.t === 'credit' && out!.grant(m.n), data: () => {}, closed: () => {} });
    const cb: Channel = new Channel(b, {
      message: () => {},
      data: (_id, chunk, end) => {
        assert.ok(input!.push(chunk, end), 'within the credit');
        most = Math.max(most, (input as unknown as { queue: unknown[] }).queue.length);
      },
      closed: () => {},
    });
    const limits = { frame: 4096, message: 1 << 20, credit: 4 };
    for (const c of [ca, cb]) (c.local = limits), (c.peer = limits);
    input = new InStream(cb, 1);
    out = new OutStream(ca, 1);
    const payload = Uint8Array.from({ length: 200_000 }, (_, i) => i & 255);
    const writing = out.write(payload, true);
    const parts: Uint8Array[] = [];
    for (;;) {
      await sleep(1);
      const chunk = await input.next();
      if (chunk === null) break;
      parts.push(chunk);
    }
    await writing;
    assert.deepEqual(Buffer.concat(parts), Buffer.from(payload));
    assert.ok(most <= 4, `held ${most} chunks`);
    assert.equal(input.push(new Uint8Array(1), false), true);
    for (let i = 0; i < 3; i++) input.push(new Uint8Array(1), false);
    assert.equal(input.push(new Uint8Array(1), false), false, 'a fifth chunk is beyond the credit');
  });

  it('keeps its heartbeat on a clock the wall clock\'s jumps do not move: an hour ahead closes nothing', async () => {
    const { ca, cb, got } = pair();
    ca.heartbeat(20, 100);
    cb.heartbeat(20, 100);
    await sleep(50);
    const realNow = Date.now; // wall clock: the test moves it
    Date.now = () => realNow() + 3_600_000;
    try {
      await sleep(200);
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(got.closed, []);
    ca.close();
    await until(() => got.closed.length === 2);
  });
});

describe('handshake', () => {
  it('welcomes a good credential and gives a toolkit for the box', async () => {
    const { hub, page, accepted } = setup();
    await page.ready;
    assert.equal(await accepted[0], 'run-1');
    const kit = await hub.toolkit('run-1');
    assert.deepEqual([kit.name, kit.state, kit.tools], ['box', 'online', ['exec', 'shell', 'jobs', 'read', 'write', 'search', 'snapshot']]);
    assert.equal((await kit.exec('true')).stdout, 'ran true\n');
    await page.close();
  });

  it('refuses a bad credential, and the page does not try again', async () => {
    const lines: string[] = [];
    const { page, accepted } = setup({ credential: 'bad', hub: { log: (l) => lines.push(l) } });
    await assert.rejects(page.ready, /refused the connection: unauthorized/);
    await assert.rejects(accepted[0], { code: 'unauthorized' });
    assert.equal(page.state, 'closed');
    await sleep(1200);
    assert.equal(accepted.length, 1);
    assert.deepEqual(lines, ['refused a connection: unauthorized']);
  });

  it('needs authenticate(), and gives it no credential to keep', async () => {
    assert.throws(() => new ToolkitHub({} as never), /needs authenticate/);
    let seen: unknown;
    const { page } = setup({ hub: { authenticate: (c, hello) => ((seen = { c, hello }), 'x') } });
    await page.ready;
    assert.deepEqual((seen as { c: string }).c, 'good');
    assert.equal(JSON.stringify((seen as { hello: unknown }).hello).includes('good'), false);
    await page.close();
  });

  it('refuses a hello without a version in common, and closes a connection that says nothing', async () => {
    const hub = new ToolkitHub({ authenticate: () => 'x', helloTimeoutMs: 100 });
    const [a, b] = memoryTransports();
    const got: string[] = [];
    let closed = 0;
    a.listen({ message: (d) => got.push(String(d)), close: (c) => (closed = c) });
    const accepted = hub.accept(b);
    a.send(JSON.stringify({ t: 'hello', protocol: PROTOCOL, versions: [99], boxes: [], limits: DEFAULT_LIMITS }));
    await assert.rejects(accepted, { code: 'version' });
    await until(() => closed === CLOSE.VERSION);
    assert.deepEqual(JSON.parse(got[0]), { t: 'refused', reason: 'no protocol version in common (this side speaks 1)', versions: [1] });
    const [c, d] = memoryTransports();
    c.listen({ message: () => {}, close: (code) => (closed = code) });
    await assert.rejects(hub.accept(d), { code: 'disconnected' });
    await until(() => closed === CLOSE.TIMEOUT);
  });
});

describe('calls', () => {
  it('streams output as events, in order, before the result', async () => {
    const { hub, page } = setup();
    const kit = await hub.toolkit('run-1');
    let seen = '';
    const r = await kit.exec('stream', { onStdout: (d) => (seen += new TextDecoder().decode(d)) });
    assert.equal(seen, 'line 0\nline 1\nline 2\n');
    assert.equal(r.exitCode, 0);
    assert.equal((await kit.exec('big')).stdout.length, 300_000, 'a result over a frame comes in parts');
    await page.close();
  });

  it('cancels across the connection: exec answers for itself, other calls fail at once', async () => {
    const { hub, page } = setup();
    const kit = await hub.toolkit('run-1');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r = await kit.exec('wait', { signal: ac.signal });
    assert.equal(r.aborted, true);
    const ac2 = new AbortController();
    const info = kit.files.info('/x');
    const hung = (kit.call('files.info', { path: '/y' }, { signal: ac2.signal }) as Promise<unknown>);
    ac2.abort();
    await assert.rejects(hung, { code: 'cancelled' });
    // A call with a deadline is cancelled when it passes.
    await assert.rejects(kit.call('files.info', { path: '/z' }, { timeoutMs: 50 }), { code: 'timeout', message: /^The sandbox did not answer files\.info within 50 ms, so the call was cancelled; .*Check the state.*must not run twice/ });
    void info.catch(() => {});
    await page.close();
  });

  it('keeps the kind of errors, and refuses what the page does not allow', async () => {
    const { hub, page } = setup({ serve: { allow: { tools: ['read'] } } });
    const kit = await hub.toolkit('run-1');
    assert.deepEqual(kit.tools, ['read']);
    await assert.rejects(kit.files.read('nope'), (e: Error) => e instanceof ToolError && e.message === '/root/nope: no such file or directory');
    await assert.rejects(kit.files.list('/'), { name: 'H5BoxError', code: 'EACCES' });
    await assert.rejects(kit.exec('true'), (e: Error) => e instanceof ToolError && /running commands \(exec\) is not allowed/.test(e.message));
    await assert.rejects(kit.call('no.such.op'), { code: 'unknown_op' });
    // A grant to change a mount is the page's to give (writable): the server cannot ask for one, even where it may run commands.
    await assert.rejects(kit.exec('true', { writable: ['/mnt'] }), { code: 'not_allowed', message: /writable is the page's to give/ });
    await assert.rejects(kit.shell().then((sh) => sh.run('true', { writable: ['/mnt'] })), { code: 'not_allowed' });
    // The generic tools turn the refusal into text for the model.
    const { runTool } = await import('../../src/agent/generic.ts');
    assert.deepEqual(await runTool(kit, 'read_file', { path: 'nope' }), { content: 'Error: /root/nope: no such file or directory', isError: true });
    await page.close();
  });

  it("keeps audit.note's allowance on a clock the wall clock's jumps do not move: an hour back refuses nothing", async () => {
    const kit = standIn();
    (kit as unknown as { box: unknown }).box = { audit: { enabled: true, noteFrom: async () => 1 } };
    const { hub, page } = setup({ kit });
    const remote = await hub.toolkit('run-1');
    assert.equal(await remote.auditNote({ type: 'turn' }), 1);
    const realNow = Date.now; // wall clock: the test moves it
    Date.now = () => realNow() - 3_600_000;
    try {
      assert.equal(await remote.auditNote({ type: 'turn' }), 1);
    } finally {
      Date.now = realNow;
    }
    await page.close();
  });
});

describe('checkpoints', () => {
  it('takes, restores, drops and lists them across the connection', async () => {
    const log: string[] = [];
    const { hub, page } = setup({ kit: standIn(log) });
    const kit = await hub.toolkit('run-1');
    assert.ok(kit.tools.includes('snapshot'));
    assert.deepEqual(await kit.checkpoint(), { id: 1, time: 0, inodes: 9, recorded: 9, bytes: 0, ms: 1 });
    assert.deepEqual(await kit.rollback(1, { processes: 'keep' }), { changed: 2, killed: [], ms: 1 });
    await kit.dropCheckpoint(1);
    assert.deepEqual(await kit.checkpoints(), []);
    assert.deepEqual(log, ['snapshot.take', 'snapshot.restore 1 keep', 'snapshot.drop 1', 'snapshot.list']);
    await assert.rejects(kit.call('snapshot.restore', { id: 'one' }), { code: 'invalid' });
    await assert.rejects(kit.call('snapshot.restore', { id: 1, processes: 'pause' }), { code: 'invalid' });
    await page.close();
  });

  it("are the server's own: it lists, restores and drops only those it took, also after the page connects again; the page's own reach all", async () => {
    // Kept as a box keeps them: ids counted up, an id it does not have refused.
    const taken = new Map<number, { id: number; time: number; inodes: number; recorded: number; bytes: number; ms: number }>();
    let next = 1;
    const none = (id: number) => new H5BoxError(`ENOENT: no snapshot ${id}`, 2);
    const local = Object.assign(standIn() as unknown as Record<string, unknown>, {
      checkpoint: async () => {
        const info = { id: next++, time: 0, inodes: 9, recorded: 9, bytes: 0, ms: 1 };
        taken.set(info.id, info);
        return info;
      },
      rollback: async (id: number) => {
        if (!taken.has(id)) throw none(id);
        return { changed: 1, killed: [], ms: 1 };
      },
      dropCheckpoint: async (id: number) => {
        if (!taken.delete(id)) throw none(id);
      },
      checkpoints: async () => [...taken.values()],
    }) as unknown as AgentToolkit;
    const { hub, page, ends } = setup({ kit: local });
    const kit = await hub.toolkit('run-1');
    const users = await local.checkpoint(); // the page's own, as H5Box.snapshot()
    const mine = await kit.checkpoint();
    const other = await kit.checkpoint();
    assert.deepEqual((await kit.checkpoints()).map((c) => c.id), [mine.id, other.id]);
    // The page's own reads as one the box never had.
    for (const id of [users.id, 99]) {
      await assert.rejects(kit.rollback(id), { name: 'H5BoxError', code: 'ENOENT', message: `ENOENT: no snapshot ${id}` });
      await assert.rejects(kit.dropCheckpoint(id), { name: 'H5BoxError', code: 'ENOENT', message: `ENOENT: no snapshot ${id}` });
    }
    assert.deepEqual([...taken.keys()], [users.id, mine.id, other.id]);
    // Still the server's after the connection drops and the page connects again.
    ends[0].close(1006, 'the network went away');
    await until(() => kit.state === 'offline');
    await until(() => kit.state === 'online', 5000);
    assert.deepEqual((await kit.checkpoints()).map((c) => c.id), [mine.id, other.id]);
    assert.deepEqual(await kit.rollback(mine.id), { changed: 1, killed: [], ms: 1 });
    await kit.dropCheckpoint(mine.id);
    // The page reaches the server's: one it drops is gone for the server too.
    assert.deepEqual(await local.rollback(other.id), { changed: 1, killed: [], ms: 1 });
    await local.dropCheckpoint(other.id);
    assert.deepEqual(await kit.checkpoints(), []);
    await assert.rejects(kit.rollback(other.id), { code: 'ENOENT', message: `ENOENT: no snapshot ${other.id}` });
    assert.deepEqual([...taken.keys()], [users.id]);
    await page.close();
  });

  it('are refused where the page does not allow them, as by a page older than them', async () => {
    const { hub, page } = setup({ serve: { allow: { tools: ['read', 'exec'] } } });
    const kit = await hub.toolkit('run-1');
    // The server knows from the box's groups and does not ask.
    await assert.rejects(kit.checkpoint(), (e: Error) => e instanceof ToolError && e.message === 'checkpoints are not allowed in this box');
    await assert.rejects(kit.call('snapshot.take'), (e: Error) => e instanceof ToolError && e.message === 'taking and restoring checkpoints is not allowed in this box');
    const { runCheckpointTool } = await import('../../src/agent/generic.ts');
    assert.deepEqual(await runCheckpointTool(kit, 'checkpoint', {}), { content: 'Error: checkpoints are not allowed in this box', isError: true });
    await page.close();
  });
});

describe('connections', () => {
  it('fails calls under way when the connection drops, and continues when the page connects again', async () => {
    const { hub, page, ends } = setup();
    const kit = await hub.toolkit('run-1');
    const states: string[] = [];
    kit.onStatus((s) => states.push(s));
    const hung = kit.files.info('/x');
    // The same through an adapter: the model is told the outcome is unknown.
    const { runClaudeTool } = await import('../../src/agent/claude.ts');
    const viewing = runClaudeTool(kit, { type: 'tool_use', id: 'v', name: 'str_replace_based_edit_tool', input: { command: 'view', path: '/x' } });
    await sleep(20);
    ends[0].close(1006, 'the network went away');
    await assert.rejects(hung, { code: 'disconnected' });
    const told = await viewing;
    assert.equal(told?.is_error, true);
    assert.match(
      told!.content as string,
      /^Error: the outcome of this call is unknown\. The connection to the sandbox dropped while this call was under way \(1006: the network went away\).*Do not just repeat it: first check what it did.*above all before redoing a step that must not run twice.*if it is back within 60 s, its shell session \(directory, variables\), background jobs and files are as they were\.$/,
    );
    assert.equal(kit.state, 'offline');
    // A call made while offline waits for the page.
    const later = kit.exec('after');
    await until(() => kit.state === 'online', 5000);
    assert.equal((await later).stdout, 'ran after\n');
    assert.equal(await hub.toolkit('run-1'), kit, 'the same toolkit');
    assert.deepEqual(states, ['offline', 'online']);
    assert.equal(page.state, 'online');
    await page.close();
  });

  it('says the box is lost when the page serves a new one under the name, or closes it', async () => {
    const { hub, page } = setup();
    const kit = await hub.toolkit('run-1');
    const fresh = hub.onToolkit(() => {});
    // The page reloaded: a new serving of the box under the same name.
    const [a, b] = memoryTransports();
    void hub.accept(b);
    const reloaded = serveToolkit(standIn(), a, { credential: 'good' });
    await reloaded.ready;
    await until(() => kit.state === 'lost');
    await assert.rejects(kit.exec('x'), { code: 'box_lost' });
    assert.match(kit.lostReason, /reloaded/);
    const { runTool } = await import('../../src/agent/generic.ts');
    const told = await runTool(kit, 'read_file', { path: 'a.txt' });
    assert.equal(told.isError, true);
    assert.match(told.content, /^Error: the sandbox was reset\. The box this work ran in is gone \(another box took its place.*every file, background process and shell state.*set up again what the task needs\.$/);
    const next = await hub.toolkit('run-1');
    assert.notEqual(next, kit);
    assert.equal((await next.exec('y')).stdout, 'ran y\n');
    fresh();
    await reloaded.close('done');
    await until(() => next.state === 'lost');
    assert.match(next.lostReason, /the page closed the box: done/);
    await page.close();
  });

  it('loses a box that does not come back within the grace period', async () => {
    const { hub, page, ends } = setup({ hub: { graceMs: 100 }, serve: { reconnect: false } });
    const kit = await hub.toolkit('run-1');
    ends[0].close(1006, 'gone');
    await until(() => kit.state === 'lost');
    assert.match(kit.lostReason, /did not connect again within 100 ms/);
    assert.equal(page.state, 'closed');
  });

  it('serves several boxes on one connection and tells when one goes', async () => {
    const log: string[] = [];
    const { hub, page } = setup();
    await page.ready;
    page.add(standIn(log), { name: 'second', allow: { tools: ['exec'] } });
    const second = await hub.toolkit('run-1', 'second');
    assert.deepEqual(second.tools, ['exec']);
    await second.exec('here');
    assert.deepEqual(log, ['exec here']);
    assert.throws(() => page.add(standIn(), { name: 'second' }), /served already/);
    await second.close();
    assert.deepEqual(log, ['exec here', 'close']);
    await page.remove('second');
    await until(() => second.state === 'lost');
    assert.equal((await hub.toolkit('run-1')).state, 'online');
    await page.close();
  });
});

export type { RemoteToolkit, ToolkitServer };
