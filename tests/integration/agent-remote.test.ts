// The agent tools across a connection (src/agent/remote, src/agent/mcp.ts):
// a box under Node served with serveToolkit() to a ToolkitHub, over a
// connection in memory and over a real WebSocket on this machine; the
// adapters giving the same results as on the box itself; file transfer;
// what the page allows; a dropped connection and a reloaded page; and the
// MCP server, driven by the SDK's own client.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SignJWT } from 'jose';
import { WebSocket as WsClient } from 'ws';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { bootH5Box, mountImage, type CommandLimits, type H5Box } from '../../src/node/index.ts';
import { AgentToolkit, type Toolkit, type ToolkitOptions } from '../../src/agent/toolkit.ts';
import { runClaudeTools } from '../../src/agent/claude.ts';
import { runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { runTool } from '../../src/agent/generic.ts';
import { ToolError } from '../../src/agent/text.ts';
import { ToolkitHub, type RemoteToolkit } from '../../src/agent/remote/client.ts';
import { serveToolkit, type ServeOptions, type ToolkitServer } from '../../src/agent/remote/serve.ts';
import { memoryTransports, webSocketTransport, type WebSocketLike } from '../../src/agent/remote/transport.ts';
import { createMcpServer, NOTES_URI } from '../../src/agent/mcp.ts';
import { createSidecar, jwtCredentials, type Sidecar } from '../../examples/agent-remote/sidecar.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const BUSYBOX = hasApp('busybox');
const SKIP = { skip: !BUSYBOX && 'needs BusyBox in demo/apps (the shell session)' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const OPTIONS = { cwd: '/root', timeoutMs: 20000, killGraceMs: 500 };

async function until(fn: () => boolean | Promise<boolean>, ms = 10000): Promise<void> {
  const t0 = performance.now();
  while (!(await fn())) {
    if (performance.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(20);
  }
}

async function bootBox(): Promise<H5Box> {
  const { box, kernel } = bootH5Box();
  await mountImage(kernel, await rootfsImage(BUSYBOX));
  return box;
}

/** Processes left besides init. */
async function leftovers(box: H5Box): Promise<string[]> {
  return (await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').map((p) => p.argv.join(' '));
}

/** A hub, and `box` served to it over memory transports as `name`. */
async function inMemory(
  box: H5Box,
  serve: ServeOptions = {},
  hub = new ToolkitHub({ authenticate: (c) => (c === 'token' ? 'run' : false), toolkit: OPTIONS }),
  limits?: CommandLimits,
  options: ToolkitOptions = {},
) {
  const local = new AgentToolkit(box, { ...OPTIONS, limits, ...options });
  const page = serveToolkit(
    local,
    () => {
      const [a, b] = memoryTransports();
      void hub.accept(b).catch(() => {});
      return a;
    },
    { credential: 'token', ...serve },
  );
  await page.ready;
  return { hub, page, local, kit: await hub.toolkit('run', serve.name ?? 'box') };
}

describe('remote tools over a connection in memory', SKIP, () => {
  let box: H5Box;
  let page: ToolkitServer;
  let local: AgentToolkit;
  let kit: RemoteToolkit;
  before(async () => {
    box = await bootBox();
    ({ page, local, kit } = await inMemory(box));
  });
  after(async () => {
    await kit.close();
    await page.close();
    await local.close();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('runs exec as the box does: stdin, binary output, streamed output, timeout, abort', async () => {
    const r = await kit.exec('cat; echo "$GREETING" >&2; exit 3', { stdin: new Uint8Array([104, 105, 10]), env: { GREETING: 'hello' } });
    assert.deepEqual([r.stdout, r.stderr, r.exitCode, r.timedOut], ['hi\n', 'hello\n', 3, false]);
    assert.equal((await kit.exec(['echo', 'a  b', '$HOME'])).stdout, 'a  b $HOME\n');
    await assert.rejects(kit.exec(['no-such-program']), { name: 'H5BoxError', code: 'ENOENT' });
    const bin = await kit.exec("printf '\\000\\001\\377'", { encoding: 'buffer' });
    assert.deepEqual([...bin.stdout], [0, 1, 255]);
    let streamed = 0;
    const big = await kit.exec('seq 1 200000', { maxOutputBytes: 1000, onStdout: (d) => (streamed += d.byteLength) });
    assert.equal(streamed, 1288895);
    assert.equal(big.truncated, true);
    const slow = await kit.exec('sleep 30', { timeoutMs: 300 });
    assert.deepEqual([slow.timedOut, slow.signal], [true, 'SIGTERM']);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t0 = performance.now();
    const aborted = await kit.exec('sleep 30', { signal: ac.signal });
    assert.equal(aborted.aborted, true);
    assert.ok(performance.now() - t0 < 5000);
  });

  it('gives the adapters the same results as the box itself', async () => {
    const dir = '/tmp/same';
    const run = async (k: Toolkit) => {
      await box.remove(dir, { recursive: true }).catch(() => {});
      const out: unknown[] = [];
      for (const [name, args] of [
        ['bash', { command: `mkdir -p ${dir} && cd ${dir} && export STAGE=one && echo ready` }],
        ['write_file', { path: 'app.py', content: 'def greet():\n    return "hi"\n' }],
        ['edit_file', { path: 'app.py', old_string: '"hi"', new_string: '"hello"' }],
        ['edit_file', { path: 'app.py', old_string: 'nowhere', new_string: 'x' }],
        ['read_file', { path: 'app.py', offset: 2 }],
        ['list_dir', { path: dir }],
        ['glob', { pattern: '**/*.py' }],
        ['glob', { pattern: `${'+(a)'.repeat(16)}b` }],
        ['grep', { pattern: 'hel+o', context: 1 }],
        ['grep', { pattern: 'hel+o', glob: `{a,b}${'*'.repeat(1020)}` }],
        ['bash', { command: 'pwd; echo $STAGE; ls missing' }],
        ['bash', { command: 'sleep 30', timeout_ms: 300 }],
      ] as const) out.push(await runTool(k, name, args));
      out.push(
        (
          await runClaudeTools(k, [
            { type: 'tool_use', id: 'c1', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'app.py', view_range: [1, -1] } },
            { type: 'tool_use', id: 'c2', name: 'str_replace_based_edit_tool', input: { command: 'insert', path: 'app.py', insert_line: 0, insert_text: '# top' } },
            { type: 'tool_use', id: 'c3', name: 'str_replace_based_edit_tool', input: { command: 'view', path: dir } },
          ] as never)
        ).results,
      );
      out.push(
        (
          await runOpenAIToolCalls(k, [
            { type: 'shell_call', call_id: 'o1', action: { commands: [`cd ${dir}`, 'ls; echo warn >&2'], timeout_ms: 10000 } },
            { type: 'apply_patch_call', call_id: 'o2', operation: { type: 'update_file', path: 'app.py', diff: '@@ def greet():\n-    return "hello"\n+    return "hello, world"\n' } },
            { type: 'apply_patch_call', call_id: 'o3', operation: { type: 'delete_file', path: 'nothing.txt' } },
          ] as never)
        ).items,
      );
      out.push(await box.readFile(`${dir}/app.py`, 'utf-8'));
      return out;
    };
    const here = await run(local);
    const there = await run(kit);
    assert.deepEqual(there, here);
    assert.match(JSON.stringify(here), /hello, world/);

    // A search past its time limit (0 ms: at once) gives what it found and says so, the same way remotely.
    const late = await inMemory(box, { name: 'late' }, undefined, undefined, { searchTimeMs: 0 });
    const searches = async (k: Toolkit) => [await runTool(k, 'glob', { pattern: '**/*.py', path: dir }), await runTool(k, 'grep', { pattern: 'hello', path: dir })];
    const lateHere = await searches(late.local);
    assert.deepEqual(await searches(late.kit), lateHere);
    assert.match(lateHere[0].content, /^No files matched \*\*\/\*\.py before the search stopped\.\n\[stopped after 0 s, so the list is incomplete/);
    assert.match(lateHere[1].content, /^No matches in the 0 file\(s\) searched before the search stopped\.\n\[stopped after 0 s/);
    await late.kit.close();
    await late.page.close();
    await late.local.close();
  });

  it('keeps each shell session\'s state, and opens more of them', async () => {
    const own = await kit.shell();
    await own.run('cd /usr && export A=1');
    const other = await kit.openShell({ cwd: '/tmp' });
    assert.equal((await other.run('pwd; echo "[$A]"')).output, '/tmp\n[]\n');
    assert.equal((await own.run('pwd; echo "[$A]"')).output, '/usr\n[1]\n');
    let streamed = '';
    const r = await other.run('echo one; sleep 0.2; echo two', { onOutput: (d) => (streamed += new TextDecoder().decode(d)) });
    assert.equal(r.output, 'one\ntwo\n');
    assert.equal(streamed, 'one\ntwo\n');
    await other.close();
    await assert.rejects(other.run('true'), { code: 'invalid' });
    await own.restart();
    assert.equal((await own.run('echo "[$A]"')).output, '[]\n');
  });

  it('runs background jobs', async () => {
    const job = await kit.jobs.start('echo started; sleep 0.3; echo done');
    const out = await kit.jobs.wait(job.id, 10000);
    assert.deepEqual([out.running, out.exitCode, out.stdout], [false, 0, 'started\ndone\n']);
    assert.equal((await kit.jobs.list()).length, 1);
    await kit.jobs.forget(job.id);
    const long = await kit.jobs.start('sleep 30');
    const killed = await kit.jobs.kill(long.id, 200);
    assert.equal(killed.running, false);
  });

  it('holds commands to the limits the server asks for (or the page\'s own, if tighter), and says which took effect', async () => {
    // The page's own: memory. The server's: CPU time, for one command, a shell of its own, a job.
    const own = await inMemory(box, { name: 'limited' }, undefined, { memoryBytes: 64 << 20 });
    try {
      const shell = await own.kit.shell();
      const cpu = await shell.run('/opt/tests/limits spin', { limits: { cpuMs: 500 } });
      assert.deepEqual(cpu.limitsHit, [{ kind: 'cpu', scope: 'command', limit: 500, count: 1 }]);
      const text = own.kit.describe(cpu);
      assert.equal(text.isError, true);
      assert.match(text.content, /The command was killed: it used more CPU time than its limit of 0\.5 s\./);
      // Asking for more memory than the page allows gets the page's.
      const mem = await shell.run('/opt/tests/limits maps', { limits: { memoryBytes: 1 << 30 } });
      assert.equal(mem.limitsHit[0]?.limit, 64 << 20);
      assert.match(own.kit.describe(mem).content, /memory limit of 64 MiB: memory allocations failed with ENOMEM/);
      const exec = await own.kit.exec(['/opt/tests/limits', 'forks'], { limits: { tasks: 4 } });
      assert.equal(exec.stdout, 'forked 3, then EAGAIN\n');
      assert.deepEqual(exec.limitsHit, [{ kind: 'tasks', scope: 'command', limit: 4, count: 1 }]);
      const job = await own.kit.jobs.start('/opt/tests/limits spin', { limits: { cpuMs: 300 } });
      const done = await own.kit.jobs.wait(job.id, 10000);
      assert.equal(done.signal, 'SIGKILL');
      assert.deepEqual(done.limitsHit, [{ kind: 'cpu', scope: 'command', limit: 300, count: 1 }]);
      await assert.rejects(shell.run('true', { limits: { cpuMs: -1 } }), /limits\.cpuMs must be a positive number/);
    } finally {
      await own.kit.close();
      await own.page.close();
      await own.local.close();
    }
  });

  it('moves large files both ways in chunks, whole or not at all', async () => {
    const data = randomBytes(20 << 20);
    const t0 = performance.now();
    assert.deepEqual(await kit.upload('/tmp/big/in.bin', data, { mode: 0o600 }), { path: '/tmp/big/in.bin', bytes: data.byteLength });
    const up = performance.now() - t0;
    assert.equal((await box.stat('/tmp/big/in.bin')).mode, 0o600);
    const back = await kit.readBytes('/tmp/big/in.bin');
    console.log(`  20 MiB in memory: up ${Math.round(up)} ms, down ${Math.round(performance.now() - t0 - up)} ms`);
    assert.equal(createHash('sha256').update(back).digest('hex'), createHash('sha256').update(data).digest('hex'));
    // In chunks from a stream; a failing source leaves no file.
    async function* parts() {
      yield new TextEncoder().encode('a');
      yield new TextEncoder().encode('b');
    }
    await kit.upload('/tmp/big/ab.txt', parts());
    assert.equal(await box.readFile('/tmp/big/ab.txt', 'utf-8'), 'ab');
    async function* broken() {
      yield new Uint8Array(100_000);
      throw new Error('the source failed');
    }
    await assert.rejects(kit.upload('/tmp/big/broken.bin', broken()), /the source failed/);
    await until(async () => (await box.readDirectory('/tmp/big')).length === 2);
    assert.deepEqual((await box.readDirectory('/tmp/big')).map((e) => e.name).sort(), ['ab.txt', 'in.bin']);
    await assert.rejects(kit.readBytes('/tmp/big/none'), (e: Error) => e instanceof ToolError && /no such file/.test(e.message));
    // A stream cancelled half way.
    const reader = kit.download('/tmp/big/in.bin').getReader();
    await reader.read();
    await reader.cancel();
    assert.equal((await kit.exec('echo still here')).stdout, 'still here\n');
    await box.remove('/tmp/big', { recursive: true });
  });
});

describe('what the page allows', SKIP, () => {
  let box: H5Box;
  let page: ToolkitServer;
  let local: AgentToolkit;
  let kit: RemoteToolkit;
  before(async () => {
    box = await bootBox();
    await box.writeFile('/srv/data/notes.txt', 'inside\n');
    await box.writeFile('/srv/data/sub/more.txt', 'more inside\n');
    await box.createDirectory('/srv/data/out', { recursive: true });
    await box.symlink('/etc', '/srv/data/etc-link');
    ({ page, local, kit } = await inMemory(box, { allow: { tools: ['read', 'write', 'search'], read: ['/srv/data'], write: ['/srv/data/out'] } }));
  });
  after(async () => {
    await page.close();
    await local.close();
    await box.shutdown();
  });

  it('keeps the file tools to the allowed directories, not through links', async () => {
    assert.equal((await kit.files.readText('/srv/data/notes.txt')).text, 'inside\n');
    const denied = async (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: Error) => e instanceof ToolError && re.test(e.message));
    await denied(kit.files.readText('/etc/passwd'), /\/etc\/passwd is outside what this box lets you read \(\/srv\/data\)/);
    await denied(kit.files.readText('/srv/data/../../etc/passwd'), /outside/);
    await denied(kit.files.readText('/srv/data/etc-link/passwd'), /\/srv\/data\/etc-link is a symbolic link/);
    await denied(kit.files.write('/srv/data/x.txt', 'no'), /outside what this box lets you change \(\/srv\/data\/out\)/);
    assert.equal((await kit.files.write('/srv/data/out/y.txt', 'yes')).created, true);
    await denied(kit.readBytes('/etc/hostname'), /outside/);
    await denied(kit.upload('/tmp/z', 'no'), /outside/);
    await denied(kit.files.glob('/**/*.txt'), /\/ is outside/);
    assert.deepEqual((await kit.files.glob('**/*.txt', { path: '/srv/data' })).paths, ['/srv/data/notes.txt', '/srv/data/out/y.txt', '/srv/data/sub/more.txt']);
    assert.deepEqual((await kit.files.grep('inside', { path: '/srv/data' })).files, ['/srv/data/notes.txt', '/srv/data/sub/more.txt']);
    await denied(kit.files.grep('root', { path: '/etc' }), /outside/);
  });

  it('refuses the tools it does not allow, and the model is told', async () => {
    assert.deepEqual(kit.tools, ['read', 'write', 'search']);
    assert.deepEqual(await runTool(kit, 'bash', { command: 'cat /etc/passwd' }), { content: 'Error: the shell session is not allowed in this box', isError: true });
    await assert.rejects(kit.exec('true'), /running commands \(exec\) is not allowed/);
    await assert.rejects(kit.jobs.list(), /background jobs is not allowed/);
  });
});

describe('remote tools over a WebSocket on this machine', SKIP, () => {
  let box: H5Box;
  let wss: WebSocketServer;
  let url: string;
  let hub: ToolkitHub;
  const sockets: WsSocket[] = [];
  const servers: ToolkitServer[] = [];
  let local: AgentToolkit;
  before(async () => {
    box = await bootBox();
    hub = new ToolkitHub({ authenticate: (c) => (c === 'ws-token' ? 'ws-run' : false), toolkit: OPTIONS, graceMs: 20000 });
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
    await new Promise((r) => wss.once('listening', r));
    url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}/`;
    wss.on('connection', async (ws) => {
      sockets.push(ws);
      hub.accept(await webSocketTransport(ws as unknown as WebSocketLike)).catch(() => {});
    });
    local = new AgentToolkit(box, OPTIONS);
  });
  after(async () => {
    for (const s of servers) await s.close();
    await local.close();
    hub.close();
    await new Promise((r) => wss.close(r));
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  const serve = (kit: AgentToolkit) => {
    // Node's own WebSocket client, as a page's would be.
    const s = serveToolkit(kit, () => webSocketTransport(url), { credential: 'ws-token' });
    servers.push(s);
    return s;
  };

  it('runs commands, keeps the shell, searches and cancels across the WebSocket', async () => {
    await serve(local).ready;
    const kit = await hub.toolkit('ws-run');
    assert.equal((await kit.exec('echo over the socket')).stdout, 'over the socket\n');
    assert.deepEqual(await runTool(kit, 'bash', { command: 'mkdir -p /tmp/ws && cd /tmp/ws && echo needle > a.txt && export KEEP=kept' }), { content: '(no output)', isError: false });
    assert.equal((await runTool(kit, 'grep', { pattern: 'need' })).content, '/tmp/ws/a.txt:1:needle');
    const data = randomBytes(8 << 20);
    const t0 = performance.now();
    await kit.upload('/tmp/ws/data.bin', data);
    const up = performance.now() - t0;
    assert.ok(Buffer.from(await kit.readBytes('/tmp/ws/data.bin')).equals(data));
    console.log(`  8 MiB over a WebSocket on this machine: up ${Math.round(up)} ms, down ${Math.round(performance.now() - t0 - up)} ms`);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const out = await kit.bash('sleep 30; echo never', { signal: ac.signal });
    assert.deepEqual(out, { content: 'The command was cancelled. Everything it started was ended (1 process), background jobs included.\nExit code 130.', isError: true });
    assert.equal((await kit.bash('echo $KEEP')).content, 'kept');
  });

  it('fails what was under way when the connection drops, then goes on where it was', async () => {
    const kit = await hub.toolkit('ws-run');
    const under = kit.bash('echo started > /tmp/ws/started; sleep 30');
    await sleep(300);
    sockets[sockets.length - 1].terminate();
    // The model is told the outcome is unknown and what to do, not left with a silent retry.
    const told = await under;
    assert.equal(told.isError, true);
    assert.match(told.content, /^Error: the outcome of this call is unknown\. The connection to the sandbox dropped while this call was under way/);
    assert.equal(kit.state, 'offline');
    // The page reconnects by itself; the call waits for it.
    assert.deepEqual(await kit.bash('pwd; echo $KEEP; cat started'), { content: '/tmp/ws\nkept\nstarted', isError: false });
    assert.equal(kit.state, 'online');
    assert.equal(await hub.toolkit('ws-run'), kit);
    await until(async () => !(await leftovers(box)).some((p) => p.includes('sleep 30')));
  });

  it('tells the server a reloaded page\'s box is another one', async () => {
    const old = await hub.toolkit('ws-run');
    // As a page reloaded would: a new toolkit served under the same name.
    const reloaded = new AgentToolkit(box, OPTIONS);
    await serve(reloaded).ready;
    await until(() => old.state === 'lost');
    await assert.rejects(old.exec('true'), { code: 'box_lost' });
    assert.match((await runTool(old, 'bash', { command: 'ls' })).content, /^Error: the sandbox was reset\. The box this work ran in is gone/);
    const kit = await hub.toolkit('ws-run');
    assert.notEqual(kit, old);
    assert.equal((await kit.bash('echo "[$KEEP]"; pwd')).content, '[]\n/root');
    await reloaded.close();
  });

  it('refuses a page with a bad credential', async () => {
    const s = serveToolkit(local, () => webSocketTransport(url), { credential: 'wrong', name: 'other' });
    await assert.rejects(s.ready, /refused the connection: unauthorized/);
    assert.equal(s.state, 'closed');
  });
});

describe('the MCP server', SKIP, () => {
  let box: H5Box;
  let page: ToolkitServer;
  let local: AgentToolkit;
  let kit: RemoteToolkit;
  let client: Client;
  before(async () => {
    box = await bootBox();
    await box.writeFile('/etc/h5box/agent.md', '# The sandbox\nBusyBox is here.\n');
    ({ page, local, kit } = await inMemory(box));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(kit).connect(a);
    client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
  });
  after(async () => {
    await client.close();
    await page.close();
    await local.close();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('lists the generic tools with their schemas, and runs them in the box', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['bash', 'read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep']);
    assert.deepEqual(tools.find((t) => t.name === 'grep')?.annotations, { readOnlyHint: true });
    assert.deepEqual((tools.find((t) => t.name === 'read_file')?.inputSchema as { required: string[] }).required, ['path']);
    const text = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content[0].text, isError: r.isError ?? false };
    };
    assert.deepEqual(await text('bash', { command: 'mkdir -p /tmp/mcp && cd /tmp/mcp && echo from mcp > m.txt && cat m.txt' }), { text: 'from mcp', isError: false });
    assert.deepEqual(await text('read_file', { path: 'm.txt' }), { text: '     1\tfrom mcp', isError: false });
    assert.deepEqual(await text('grep', { pattern: 'mcp$' }), { text: '/tmp/mcp/m.txt:1:from mcp', isError: false });
    assert.deepEqual(await text('edit_file', { path: 'm.txt', old_string: 'absent', new_string: 'x' }), {
      text: 'Error: No match: old_str does not occur in /tmp/mcp/m.txt. It must match exactly, whitespace and indentation included.',
      isError: true,
    });
    const bad = await text('read_file', { path: 7 });
    assert.equal(bad.isError, true, 'arguments are checked against the schema');
  });

  it('gives the box\'s notes as a resource and in a prompt', async () => {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri), [NOTES_URI]);
    const read = await client.readResource({ uri: NOTES_URI });
    assert.equal((read.contents[0] as { text: string }).text, '# The sandbox\nBusyBox is here.');
    const prompt = await client.getPrompt({ name: 'sandbox' });
    assert.match((prompt.messages[0].content as { text: string }).text, /Use the tools to do the task in it\.\n\n# The sandbox\nBusyBox is here\.\n$/);
  });

  it('cancels a tool call the client gives up on, in the box', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(client.callTool({ name: 'bash', arguments: { command: 'sleep 30' } }, { signal: ac.signal }));
    await until(async () => !(await leftovers(box)).some((p) => p.includes('sleep 30')));
    assert.equal(((await client.callTool({ name: 'bash', arguments: { command: 'pwd' } })) as { content: { text: string }[] }).content[0].text, '/tmp/mcp');
  });

  it('offers only the tools the page allows', async () => {
    const restricted = await inMemory(box, { name: 'ro', allow: { tools: ['read', 'search'] } }, new ToolkitHub({ authenticate: () => 'run' }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(restricted.kit).connect(a);
    const c = new Client({ name: 'test', version: '1' });
    await c.connect(b);
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ['read_file', 'list_dir', 'glob', 'grep']);
    await c.close();
    await restricted.page.close();
    await restricted.local.close();
  });
});

describe('an MCP sidecar for several users (examples/agent-remote)', SKIP, () => {
  const SECRET = 'a secret the backend and the sidecar share';
  const KEY = 'the backend\'s key to the MCP endpoint';
  let box: H5Box;
  let sidecar: Sidecar;
  let base: string;
  const pages: ToolkitServer[] = [];
  const kits: AgentToolkit[] = [];
  /** A token as a backend in any language signs one (an HS256 JWT). */
  const token = (sub: string, expS = 300) =>
    new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setJti(randomBytes(12).toString('hex')).setExpirationTime(Math.floor(Date.now() / 1000) + expS).sign(new TextEncoder().encode(SECRET)); // wall clock: a token's expiry
  /** A user's page: its boxes, each a toolkit in its own directory. */
  async function userPage(identity: string, boxes: { name: string; dir: string; allow?: ServeOptions['allow'] }[]) {
    let page: ToolkitServer | null = null;
    for (const b of boxes) {
      await box.createDirectory(b.dir, { recursive: true });
      const kit = new AgentToolkit(box, { ...OPTIONS, cwd: b.dir });
      kits.push(kit);
      if (!page) pages.push((page = serveToolkit(kit, () => webSocketTransport(`${base.replace('http', 'ws')}/`), { name: b.name, allow: b.allow, credential: () => token(identity) })));
      else page.add(kit, { name: b.name, allow: b.allow });
    }
    await page!.ready;
    return page!;
  }
  const mcpClient = async (path: string, key = KEY) => {
    const client = new Client({ name: 'backend', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0].text, isError: r.isError ?? false };
  };

  before(async () => {
    box = await bootBox();
    sidecar = createSidecar({ authenticate: jwtCredentials(SECRET), origins: ['https://app.example'], mcpKey: KEY, waitMs: 300 });
    await new Promise<void>((r) => sidecar.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(sidecar.server.address() as { port: number }).port}`;
    await userPage('alice', [
      { name: 'main', dir: '/tmp/alice-main' },
      { name: 'scratch', dir: '/tmp/alice-scratch' },
    ]);
    await userPage('bob', [{ name: 'main', dir: '/tmp/bob', allow: { tools: ['read', 'search'] } }]);
  });
  after(async () => {
    for (const p of pages) await p.close();
    for (const k of kits) await k.close();
    await sidecar.close();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('routes each MCP request to the box its path names, also at once', async () => {
    const [aliceMain, aliceScratch, bobMain] = await Promise.all(['/mcp/alice/main', '/mcp/alice/scratch', '/mcp/bob/main'].map((p) => mcpClient(p)));
    const pwd = await Promise.all([aliceMain, aliceScratch].map((c) => call(c, 'bash', { command: 'sleep 0.2; pwd' })));
    assert.deepEqual(pwd.map((r) => r.text), ['/tmp/alice-main', '/tmp/alice-scratch']);
    await call(aliceMain, 'write_file', { path: 'only-alice.txt', content: 'mine\n' });
    assert.deepEqual(await call(aliceScratch, 'glob', { pattern: '*.txt' }), { text: 'No files match *.txt.', isError: false });
    assert.deepEqual(await call(aliceMain, 'glob', { pattern: '*.txt' }), { text: '/tmp/alice-main/only-alice.txt', isError: false });
    // Bob's page allows reading and searching only: that is all his MCP server offers.
    assert.deepEqual((await bobMain.listTools()).tools.map((t) => t.name), ['read_file', 'list_dir', 'glob', 'grep']);
    for (const c of [aliceMain, aliceScratch, bobMain]) await c.close();
  });

  it('tells the model when no page serves the box', async () => {
    const carol = await mcpClient('/mcp/carol/main');
    const r = await call(carol, 'bash', { command: 'pwd' });
    assert.deepEqual(r, { text: 'Error: the sandbox is not available: box main did not connect within 300 ms', isError: true });
    await carol.close();
  });

  it('needs the key for MCP, and a fresh signed token for each page connection', async () => {
    const post = (headers: Record<string, string>) => fetch(`${base}/mcp/alice/main`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: '{}' });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Authorization: 'Bearer wrong' })).status, 401);
    await assert.rejects(mcpClient('/mcp/alice/main', 'wrong'));
    const once = await token('mallory');
    const first = serveToolkit(kits[0], () => webSocketTransport(`${base.replace('http', 'ws')}/`), { name: 'm1', credential: once });
    await first.ready;
    const again = serveToolkit(kits[0], () => webSocketTransport(`${base.replace('http', 'ws')}/`), { name: 'm2', credential: once });
    await assert.rejects(again.ready, /unauthorized/, 'a token is used once');
    const late = serveToolkit(kits[0], () => webSocketTransport(`${base.replace('http', 'ws')}/`), { name: 'm3', credential: await token('mallory', -10) });
    await assert.rejects(late.ready, /unauthorized/, 'an expired token');
    const forged = serveToolkit(kits[0], () => webSocketTransport(`${base.replace('http', 'ws')}/`), { name: 'm4', credential: `${once.slice(0, -4)}AAAA` });
    await assert.rejects(forged.ready, /unauthorized/, 'a token with a bad signature');
    await first.close();
  });

  it('admits pages only from the allowed browser origins', async () => {
    const refused = await new Promise<number>((resolve) => {
      const ws = new WsClient(`${base.replace('http', 'ws')}/`, { origin: 'https://elsewhere.example' });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => resolve(101));
    });
    assert.equal(refused, 403);
    const allowed = await new Promise<number>((resolve) => {
      const ws = new WsClient(`${base.replace('http', 'ws')}/`, { origin: 'https://app.example' });
      ws.on('open', () => (ws.close(), resolve(101)));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    });
    assert.equal(allowed, 101);
  });
});
