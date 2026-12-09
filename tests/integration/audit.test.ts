// The audit record (docs/audit.md): what a command did, attributed to its
// processes; what is counted rather than listed; external storage; HTTPS
// attributed to the program that asked, not the kernel's TLS helper; the
// embedder's events kept apart from the kernel's; checkpoints and rollbacks;
// the agent tools' calls; and the record across the agent channel (reading off
// by default, notes rate-limited).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bootH5Box, mount, mountImage, type AuditEvent, type H5Box, type Kernel, type NodeBootOptions } from '../../src/node/index.ts';
import { AgentToolkit } from '../../src/agent/toolkit.ts';
import { runTool } from '../../src/agent/generic.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { DEFAULT_TOOL_GROUPS, type RemoteError } from '../../src/agent/remote/protocol.ts';
import { serveToolkit, type AllowOptions } from '../../src/agent/remote/serve.ts';
import { memoryTransports } from '../../src/agent/remote/transport.ts';
import { browserFetch } from './cors-fetch.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const BUSYBOX = hasApp('busybox');
const HTTPS = BUSYBOX && hasApp('curl') && hasApp('tlsproxy');
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
const EINVAL = 22;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ev = AuditEvent & Record<string, any>;

async function bootBox(opts: NodeBootOptions = {}): Promise<{ box: H5Box; kernel: Kernel }> {
  const { box, kernel } = bootH5Box({ audit: true, ...opts });
  await mountImage(kernel, await rootfsImage(BUSYBOX));
  return { box, kernel };
}

async function events(box: H5Box): Promise<Ev[]> {
  return (await box.audit.read({ limit: 100000 })).events as Ev[];
}

async function sh(box: H5Box, script: string): Promise<void> {
  const r = await box.exec(['/bin/sh', '-c', script], { env: ENV });
  assert.equal(r.exitCode, 0, r.stderr);
}

describe('audit record', () => {
  it('is off unless asked: note() resolves 0, read() and subscribe() fail with EINVAL', async () => {
    const { box, kernel } = bootH5Box();
    try {
      assert.equal(box.audit.enabled, false);
      assert.ok(!kernel.audit);
      assert.equal(await box.audit.note({ type: 'turn' }), 0);
      await assert.rejects(box.audit.read(), (e: { errno?: number }) => e.errno === EINVAL);
      assert.throws(() => box.audit.subscribe(() => {}), (e: { errno?: number }) => e.errno === EINVAL);
    } finally {
      await box.shutdown();
    }
  });

  it('records a command: its processes and their files, each by process and command, and how they ended', async () => {
    const { box } = await bootBox();
    try {
      const script = 'cd /root && echo hi > b.txt && mkdir -p d && mv b.txt d/c.txt && rm d/c.txt && echo t > /tmp/t1';
      await sh(box, script);
      const all = await events(box);
      const start = all.find((e) => e.type === 'command')!;
      const cmd = start.cmd;
      assert.equal(start.kind, 'process');
      const mine = all.filter((e) => e.cmd === cmd);
      assert.equal(mine[1].type, 'exec');
      assert.deepEqual(mine[1].argv.slice(-2), ['-c', script]);
      const files = mine.filter((e) => e.type === 'file').map((e) => `${e.op} ${e.path}${e.to ? ` ${e.to}` : ''}`);
      // /tmp is listed like any other directory.
      assert.deepEqual(files, ['create /root/b.txt', 'mkdir /root/d', 'rename /root/b.txt /root/d/c.txt', 'unlink /root/d/c.txt', 'create /tmp/t1']);
      assert.equal(mine.find((e) => e.type === 'file')!.bytes, 3);
      assert.ok(mine.filter((e) => e.type === 'exit').every((e) => e.code === 0));
      assert.equal(mine.at(-1)!.type, 'command-end');
      assert.equal(new Set(mine.map((e) => e.seq)).size, mine.length);
    } finally {
      await box.shutdown();
    }
  });

  it('keeps a process init reaped at once in its command: its exit is the command’s, as its exec is', async () => {
    const { box } = await bootBox();
    try {
      // The inner shell's parent ends first: init adopts it and reaps it as it exits.
      await sh(box, '(/bin/sh -c "sleep 0.05; true" &); sleep 0.3');
      const all = await events(box);
      const cmd = all.find((e) => e.type === 'command')!.cmd;
      const mine = all.filter((e) => e.cmd === cmd);
      const execed = new Set(mine.filter((e) => e.type === 'exec').map((e) => e.pid));
      const exited = new Set(mine.filter((e) => e.type === 'exit').map((e) => e.pid));
      assert.equal(execed.size, 2, JSON.stringify(mine)); // the two shells (BusyBox runs sleep in the shell itself)
      assert.deepEqual([...execed].filter((pid) => !exited.has(pid)), [], JSON.stringify(mine));
    } finally {
      await box.shutdown();
    }
  });

  it('counts, without listing, changes in summarized directories and past perDir in one directory', async () => {
    const { box } = await bootBox({ audit: { perDir: 4 } });
    try {
      const many = Array.from({ length: 10 }, (_, i) => `/root/many/${i}`).join(' ');
      await sh(box, `mkdir -p /root/many /root/p/node_modules/x && touch ${many} /root/p/node_modules/x/a /root/p/node_modules/x/b`);
      const all = await events(box);
      const listed = all.filter((e) => e.type === 'file' && e.path.startsWith('/root/many/'));
      assert.equal(listed.length, 4);
      const counted = all.filter((e) => e.type === 'files' && e.path === '/root/many');
      assert.equal(counted.reduce((n, e) => n + (e.ops.create ?? 0), 0), 6);
      assert.ok(!all.some((e) => e.type === 'file' && e.path.startsWith('/root/p/node_modules/')));
      const nm = all.filter((e) => e.type === 'files' && e.path === '/root/p/node_modules');
      assert.equal(nm.reduce((n, e) => n + (e.ops.create ?? 0), 0), 2);
    } finally {
      await box.shutdown();
    }
  });

  it('lists every change on external storage (a host directory), still summarizing node_modules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-audit-'));
    const { box, kernel } = await bootBox({ audit: { perDir: 2 } });
    try {
      await mount(kernel, '/mnt/h', { type: 'host', directory: dir });
      await sh(box, 'cd /mnt/h && touch a1 a2 a3 a4 a5 a6 && mkdir -p node_modules/q && touch node_modules/q/z1 node_modules/q/z2');
      const all = await events(box);
      const listed = all.filter((e) => e.type === 'file' && /^\/mnt\/h\/a\d$/.test(e.path));
      assert.equal(listed.length, 6);
      assert.ok(listed.every((e) => e.mount === '/mnt/h'));
      assert.ok(!all.some((e) => e.type === 'files' && e.path === '/mnt/h'));
      assert.ok(all.some((e) => e.type === 'files' && e.path === '/mnt/h/node_modules'));
      assert.ok(!all.some((e) => e.type === 'file' && e.path.startsWith('/mnt/h/node_modules/')));
    } finally {
      await box.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the embedder’s events apart: the kernel’s types refused, the source its own', async () => {
    const { box } = await bootBox();
    try {
      await assert.rejects(box.audit.note({ type: 'exec', argv: ['rm', '-rf', '/'] }), (e: { errno?: number }) => e.errno === EINVAL);
      await assert.rejects(box.audit.note({ type: 'rollback', id: 1 }), (e: { errno?: number }) => e.errno === EINVAL);
      const seq = await box.audit.note({ type: 'turn', text: 'hello', source: 'remote', pid: 5, cmd: 9 });
      await box.writeFile('/root/after', 'x');
      const all = (await box.audit.read({ since: seq - 1 })).events as Ev[];
      assert.deepEqual(
        all.map(({ seq: _s, time: _t, ...e }) => e),
        [
          { type: 'turn', text: 'hello', pid: 0, source: 'page' },
          { type: 'file', pid: 0, op: 'create', path: '/root/after', mount: '/', fs: all[1].fs, bytes: 1, size: 1 },
        ],
      );
    } finally {
      await box.shutdown();
    }
  });

  it('marks a checkpoint and a rollback, one event each; the record is in neither a checkpoint nor a clone', { skip: !BUSYBOX && 'needs BusyBox in demo/apps' }, async () => {
    const { box } = await bootBox();
    try {
      await sh(box, 'mkdir -p /root/w && echo a > /root/w/a');
      const cp = await box.snapshot();
      await sh(box, 'echo b > /root/w/b && echo a2 > /root/w/a && rm -r /root/w');
      const sleeper = box.run('/bin/sleep', ['60']);
      await sleeper.started;
      const since = (await events(box)).at(-1)!.seq;
      const r = await box.restoreSnapshot(cp.id);
      assert.equal(await box.readFile('/root/w/a', 'utf-8'), 'a\n');
      assert.deepEqual(await sleeper.exited, { code: null, signal: 9 });
      await sleep(100);
      const all = await events(box);
      const marks = all.filter((e) => e.type === 'checkpoint' || e.type === 'rollback').map(({ seq: _s, time: _t, ...e }) => e);
      assert.deepEqual(marks, [
        { type: 'checkpoint', id: cp.id, pid: 0 },
        { type: 'rollback', id: cp.id, killed: r.killed.length, changed: r.changed, pid: 0 },
      ]);
      assert.ok(r.killed.length >= 1 && r.changed >= 3, JSON.stringify(r));
      // What the rollback put back is its one event; the processes it ended exit as ever.
      const later = all.filter((e) => e.seq > since);
      assert.ok(!later.some((e) => e.type === 'file' || e.type === 'files'), JSON.stringify(later));
      assert.ok(later.some((e) => e.type === 'exit' && e.pid === sleeper.pid && e.signal === 9), JSON.stringify(later));
      // The record lives outside the filesystem: what came after the checkpoint is still there.
      assert.ok(all.some((e) => e.type === 'file' && e.path === '/root/w/b' && e.op === 'create'));
      const clone = await box.clone();
      try {
        assert.equal(clone.audit.enabled, true);
        assert.deepEqual(await events(clone), []);
        await sh(clone, 'echo c > /root/w/c');
        assert.equal((await events(clone)).find((e) => e.type === 'file')?.path, '/root/w/c');
      } finally {
        await clone.shutdown();
      }
    } finally {
      await box.shutdown();
    }
  });

  it('streams new events to a subscriber and exports what it holds as JSON Lines', async () => {
    const { box } = await bootBox();
    try {
      const got: AuditEvent[] = [];
      const stop = box.audit.subscribe((e) => got.push(...e));
      await box.audit.note({ type: 'hello' });
      for (let i = 0; i < 100 && got.length === 0; i++) await sleep(20);
      stop();
      assert.equal(got[0]?.type, 'hello');
      const lines = (await box.audit.export()).trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.at(-1).type, 'hello');
    } finally {
      await box.shutdown();
    }
  });

  it('attributes HTTPS to the program that asked, two at once each to its own; the kernel’s TLS helper is not recorded', { skip: !HTTPS && 'needs BusyBox, curl and tlsproxy in demo/apps' }, async () => {
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      setTimeout(() => res.end(`hi ${req.url}\n`), req.url?.startsWith('/slow') ? 400 : 0);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const route = (u: URL) => `http://127.0.0.1:${port}${u.pathname}${u.search}`;
    const { box } = await bootBox({ network: { fetch: { fetch: browserFetch('https://app.example', route) } } });
    try {
      await sh(box, 'curl -sS https://a.test/one >/dev/null');
      await sh(box, 'curl -sS https://a.test/slow-a >/dev/null & curl -sS https://b.test/slow-b >/dev/null & wait');
      const all = await events(box);
      const argv = new Map(all.filter((e) => e.type === 'exec').map((e) => [e.pid, e.argv.join(' ')]));
      const net = all.filter((e) => e.type === 'net');
      assert.deepEqual(net.map((e) => e.record.url).sort(), ['https://a.test/one', 'https://a.test/slow-a', 'https://b.test/slow-b']);
      for (const e of net) {
        assert.ok(argv.get(e.pid)?.startsWith('curl') && argv.get(e.pid)!.includes(e.record.url), `${e.record.url} by pid ${e.pid}: ${argv.get(e.pid)}`);
      }
      assert.notEqual(net[1].pid, net[2].pid);
      assert.ok(!all.some((e) => JSON.stringify(e).includes('tlsproxy')), 'the TLS helper is left out');
    } finally {
      await box.shutdown();
      server.close();
    }
  });

  it('records the page’s agent tool calls: tool, then tool-end with the commands that ran', { skip: !BUSYBOX && 'needs BusyBox in demo/apps (the shell session)' }, async () => {
    const { box } = await bootBox();
    const kit = new AgentToolkit(box, { timeoutMs: 20000 });
    try {
      const out = await runTool(kit, 'bash', { command: 'echo x > /root/t.txt' });
      assert.equal(out.isError, false);
      const all = await events(box);
      const tool = all.find((e) => e.type === 'tool')!;
      const end = all.find((e) => e.type === 'tool-end')!;
      assert.equal(tool.name, 'bash');
      assert.equal(tool.source, 'page');
      assert.equal(tool.args, '{"command":"echo x > /root/t.txt"}');
      assert.equal(end.call, tool.call);
      assert.equal(end.ok, true);
      assert.equal(end.cmds.length, 1);
      assert.equal(all.find((e) => e.type === 'file' && e.path === '/root/t.txt')!.cmd, end.cmds[0]);
    } finally {
      await kit.close();
      await box.shutdown();
    }
  });
});

describe('the audit record across the agent channel', () => {
  async function served(box: H5Box, allow?: AllowOptions) {
    const hub = new ToolkitHub({ authenticate: (c) => (c === 'token' ? 'run' : false), toolkit: { timeoutMs: 20000 } });
    const page = serveToolkit(
      new AgentToolkit(box, { timeoutMs: 20000 }),
      () => {
        const [a, b] = memoryTransports();
        void hub.accept(b).catch(() => {});
        return a;
      },
      { credential: 'token', allow },
    );
    await page.ready;
    return { hub, page, kit: await hub.toolkit('run', 'box') };
  }
  const code = (c: string) => (e: RemoteError) => e.code === c;

  it('refuses reading unless the page allows it; notes are the far end’s own account, rate-limited', async () => {
    const { box } = await bootBox();
    const { hub, page, kit } = await served(box);
    try {
      assert.equal(kit.audit, true);
      await assert.rejects(kit.auditRead(), (e: RemoteError) => e.code === 'not_allowed' && e.message.includes("allow.tools"));
      const seq = await kit.auditNote({ type: 'turn', text: 'hi', source: 'page' });
      const [e] = (await box.audit.read({ since: seq - 1 })).events as Ev[];
      assert.equal(e.source, 'remote');
      assert.equal(typeof e.connection, 'string');
      await assert.rejects(kit.auditNote({ type: 'exec' }), /kernel's own/);
      // 50 a second, 100 at once.
      const results = await Promise.allSettled(Array.from({ length: 160 }, () => kit.auditNote({ type: 'burst' })));
      const ok = results.filter((r) => r.status === 'fulfilled').length;
      const limited = results.filter((r) => r.status === 'rejected' && (r.reason as RemoteError).code === 'rate_limited').length;
      assert.ok(ok >= 95 && ok < 130 && ok + limited === 160, `${ok} recorded, ${limited} refused`);
    } finally {
      await page.close();
      hub.close();
      await box.shutdown();
    }
  });

  it('with audit allowed: reads, waits for events, one waiting read a connection', async () => {
    const { box } = await bootBox();
    const { hub, page, kit } = await served(box, { tools: [...DEFAULT_TOOL_GROUPS, 'audit'] });
    try {
      await box.audit.note({ type: 'first' });
      const { events: got, last } = await kit.auditRead();
      assert.equal(got.at(-1)!.type, 'first');
      let t0 = performance.now();
      const empty = await kit.auditRead({ since: last, waitMs: 300 });
      assert.deepEqual(empty.events, []);
      assert.ok(performance.now() - t0 >= 250);
      t0 = performance.now();
      const waiting = kit.auditRead({ since: last, waitMs: 10000 });
      await sleep(100);
      await assert.rejects(kit.auditRead({ since: last, waitMs: 1000 }), code('busy'));
      setTimeout(() => void box.audit.note({ type: 'later' }), 200);
      const woke = await waiting;
      assert.equal(woke.events[0].type, 'later');
      assert.ok(performance.now() - t0 < 5000);
    } finally {
      await page.close();
      hub.close();
      await box.shutdown();
    }
  });

  it('a box without a record: the far end is told; notes are silent', async () => {
    const { box, kernel } = bootH5Box();
    await mountImage(kernel, await rootfsImage(BUSYBOX));
    const { hub, page, kit } = await served(box, { tools: [...DEFAULT_TOOL_GROUPS, 'audit'] });
    try {
      assert.equal(kit.audit, false);
      assert.equal(await kit.auditNote({ type: 'turn' }), 0);
      await assert.rejects(kit.auditRead(), /audit/);
      await assert.rejects(kit.auditRead({ waitMs: 1000 }), /audit/);
      await assert.rejects(kit.auditRead({ waitMs: 1000 }), /audit/);
    } finally {
      await page.close();
      hub.close();
      await box.shutdown();
    }
  });

  it('records the far end’s tool calls as its own account', { skip: !BUSYBOX && 'needs BusyBox in demo/apps (the shell session)' }, async () => {
    const { box } = await bootBox();
    const { hub, page, kit } = await served(box);
    try {
      const out = await runTool(kit, 'bash', { command: 'echo y > /root/r.txt' });
      assert.equal(out.isError, false);
      const all = await events(box);
      const tool = all.find((e) => e.type === 'tool')!;
      for (let i = 0; i < 50 && !all.some((e) => e.type === 'tool-end'); i++) all.push(...(await box.audit.read({ since: all.at(-1)!.seq })).events as Ev[]), await sleep(20);
      const end = all.find((e) => e.type === 'tool-end')!;
      assert.equal(tool.source, 'remote');
      assert.equal(end.source, 'remote');
      assert.equal(end.cmds?.length, 1);
      assert.equal(all.find((e) => e.type === 'file' && e.path === '/root/r.txt')!.cmd, end.cmds[0]);
    } finally {
      await page.close();
      hub.close();
      await box.shutdown();
    }
  });
});
