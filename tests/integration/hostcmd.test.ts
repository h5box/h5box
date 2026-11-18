// Host commands under Node (docs/host-commands.md): commands of the box that
// functions of the embedder carry out, run through the toolbox's hostcmd stub
// and /dev/hostcmd. The first part needs only the toolbox (the root
// filesystem image without demo/apps); the second BusyBox and bash.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { runTool } from '../../src/agent/generic.ts';
import { AgentToolkit, readAgentNotes } from '../../src/agent/toolkit.ts';
import type { HostCommandContext, HostCommands } from '../../src/api/hostcmd.ts';
import { bootH5Box, mountImage, MemoryPersistStore, type H5Box, type NodeBootOptions } from '../../src/node/index.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const BUSYBOX = hasApp('busybox');
const BASH = BUSYBOX && hasApp('bash');
const enc = new TextEncoder();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 10000): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v as NonNullable<T>;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Calls of `hang` in progress, and how the ended ones ended (their AbortSignal's reason). */
const hanging = new Map<number, HostCommandContext>();
const ended: string[] = [];
/** Bytes `big` has handed over so far. */
let bigWritten = 0;

const COMMANDS: HostCommands = {
  info: {
    description: 'Prints what it was called with.',
    run: (ctx) =>
      JSON.stringify({
        argv: ctx.argv,
        cwd: ctx.cwd,
        pid: ctx.pid,
        cmd: ctx.cmd,
        X: ctx.env.X ?? null,
        tty: [ctx.stdin.isTTY, ctx.stdout.isTTY, ctx.stderr.isTTY],
      }) + '\n',
  },
  code: (ctx) => Number(ctx.argv[1]),
  fail: () => {
    throw new Error('it failed');
  },
  up: async (ctx) => (await ctx.stdin.text()).toUpperCase(),
  noread: () => 'noread\n',
  prompt: async (ctx) => {
    await ctx.stdout.write('name? ');
    const name = new TextDecoder().decode((await ctx.stdin.read()) ?? new Uint8Array(0)).trim();
    return `hello ${name}\n`;
  },
  big: async (ctx) => {
    const total = Number(ctx.argv[1]);
    const chunk = new Uint8Array(65536).fill(97);
    chunk[chunk.length - 1] = 10;
    bigWritten = 0;
    for (; bigWritten < total; bigWritten += chunk.byteLength) await ctx.stdout.write(chunk);
  },
  count: async (ctx) => {
    let n = 0;
    for (let d = await ctx.stdin.read(); d; d = await ctx.stdin.read()) n += d.byteLength;
    return `${n}\n`;
  },
  hang: (ctx) =>
    new Promise((_, reject) => {
      hanging.set(ctx.pid, ctx);
      ctx.signal.addEventListener('abort', () => {
        hanging.delete(ctx.pid);
        ended.push((ctx.signal.reason as Error).message);
        reject(ctx.signal.reason);
      });
    }),
  nest: async (ctx) => {
    const inner = await ctx.box.exec(['info', 'inner'], { cwd: '/tmp' });
    const host = await ctx.box.readFile('/etc/hostname', 'utf-8');
    await ctx.box.writeFile('/tmp/nested', 'written by a handler\n');
    return `${inner.stdout}${host}`;
  },
};

async function bootBox(opts: NodeBootOptions = {}, apps = false): Promise<{ box: H5Box; logs: string[] }> {
  const logs: string[] = [];
  const { box, kernel } = bootH5Box({ commands: COMMANDS, log: (level, message) => logs.push(`${level}: ${message}`), ...opts });
  await mountImage(kernel, await rootfsImage(apps));
  return { box, logs };
}

/** The `hang` call of a process started now, once its handler runs. */
async function startHang(box: H5Box, args: string[] = []): Promise<{ pid: number; ctx: HostCommandContext; exited: Promise<unknown> }> {
  const p = box.run('/usr/local/bin/hang', args);
  const pid = await p.started;
  const ctx = await until('the handler', () => hanging.get(pid));
  return { pid, ctx, exited: p.exited };
}

async function endOf(ctx: HostCommandContext): Promise<string> {
  await until('the abort', () => ctx.signal.aborted);
  return (ctx.signal.reason as Error).message;
}

describe('host commands (toolbox)', () => {
  let box: H5Box;
  before(async () => ({ box } = await bootBox({ audit: true })));
  after(() => box.shutdown());

  it('are on PATH when the box boots, as stubs of the toolbox', async () => {
    const r = await box.exec('which info; ls -l /usr/local/bin/info; cat /usr/local/bin/info');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /^\/usr\/local\/bin\/info\n/);
    assert.match(r.stdout, /-rwxr-xr-x/);
    assert.match(r.stdout, /#!\/bin\/toolbox hostcmd\n# info: a command of the application that embeds this box/);
    assert.deepEqual(
      box.commands().filter((c) => c.name === 'info' || c.name === 'code'),
      [{ name: 'info', description: 'Prints what it was called with.' }, { name: 'code' }],
    );
  });

  it('get argv, environment, working directory, pid and command (as the audit record has it)', async () => {
    const r = await box.exec('export X=1; cd /tmp; info a "b c" ""');
    assert.equal(r.exitCode, 0, r.stderr);
    const seen = JSON.parse(r.stdout);
    assert.deepEqual({ ...seen, pid: 0 }, { argv: ['info', 'a', 'b c', ''], cwd: '/tmp', pid: 0, cmd: r.pid, X: '1', tty: [false, false, false] });
    const execs = (await box.audit.read({ limit: 100000 })).events.filter((e) => e.type === 'exec' && e.pid === seen.pid);
    assert.ok(execs.length > 0, 'the stub is in the audit record');
    for (const e of execs) assert.equal(e.cmd, seen.cmd);
  });

  it('exit with the code, print the text, report a throw on stderr', async () => {
    assert.equal((await box.exec(['code', '7'])).exitCode, 7);
    assert.equal((await box.exec('code 300; echo $?')).stdout, '44\n');
    assert.deepEqual(await box.exec('fail').then((r) => [r.stdout, r.stderr, r.exitCode]), ['', 'fail: it failed\n', 1]);
  });

  it('read stdin only when asked: what is typed ahead stays for the next command', async () => {
    assert.equal((await box.exec('noread; cat', { stdin: 'typed ahead\n' })).stdout, 'noread\ntyped ahead\n');
    assert.equal((await box.exec('echo abc | up')).stdout, 'ABC\n');
    assert.equal((await box.exec('up', { stdin: 'from the host' })).stdout, 'FROM THE HOST');
  });

  it('on a terminal: see it is one, leave typed-ahead input alone, end at Ctrl-C', async () => {
    let screen = '';
    const term = await box.createCustomTerminal({ cols: 120, rows: 30, onOutput: (d) => (screen += new TextDecoder().decode(d)) });
    const sh = box.run('/bin/sh', [], { terminal: term });
    term.input('info\n');
    await until('info on the terminal', () => /"tty":\[true,true,true\]/.test(screen));
    // Two lines at once: the first runs noread, which must not take the second from head.
    term.input('noread; head -n 1\ntyped ahead\n');
    // The terminal echoes both lines; then noread prints and head prints the line it read.
    await until('head to print the line', () => /noread\r\ntyped ahead\r\n/.test(screen));
    term.input('hang\n');
    const ctx = await until('the handler', () => [...hanging.values()].find((c) => c.stdin.isTTY));
    term.input('\x03');
    assert.match(await endOf(ctx), /hang ended before its handler did: killed by SIGINT/);
    term.input('exit\n');
    await sh.exited;
  });

  it('hold the handler back while nothing reads its output', async () => {
    const r = box.exec('big 52428800 | sleep 2');
    await until('big to start', () => bigWritten > 0);
    await sleep(1000);
    // The pipe, the stub's one record and the device's queue: well under a MiB.
    assert.ok(bigWritten <= 1024 * 1024, `${bigWritten} bytes handed over to a reader that reads nothing`);
    await r;
    assert.ok(bigWritten < 52428800);
  });

  it('carry 50 MiB through pipes both ways', async () => {
    const t0 = performance.now();
    const r = await box.exec('big 52428800 | count');
    assert.equal(r.stdout, '52428800\n', r.stderr);
    console.log(`  50 MiB host command to host command: ${Math.round(performance.now() - t0)} ms`);
  });

  it('write while waiting for stdin (a prompt)', async () => {
    let out = '';
    const p = box.run('/usr/local/bin/prompt', [], { openStdin: true, onStdout: (d) => (out += new TextDecoder().decode(d)) });
    await until('the prompt', () => out === 'name? ');
    await p.writeStdin('box\n');
    assert.equal((await p.exited).code, 0);
    assert.equal(out, 'name? hello box\n');
  });

  it('end with their process: kill, timeout, abort, terminate, a CPU limit, SIGPIPE, a rollback', async () => {
    let h = await startHang(box);
    await box.kill(h.pid, 15);
    assert.match(await endOf(h.ctx), /killed by SIGTERM$/);

    const timed = await box.exec('hang', { timeoutMs: 300 });
    assert.equal(timed.timedOut, true);
    assert.match(ended.at(-1)!, /killed by SIGTERM$/);

    const abort = new AbortController();
    const aborted = box.exec('hang', { signal: abort.signal });
    await until('the handler', () => hanging.size > 0);
    abort.abort();
    assert.equal((await aborted).aborted, true);
    await until('the abort', () => hanging.size === 0);

    h = await startHang(box);
    await box.terminate(h.pid);
    assert.match(await endOf(h.ctx), /killed by SIGTERM$/);

    const cpu = await box.exec('yes > /dev/null & hang', { limits: { cpuMs: 300 } });
    assert.ok(cpu.limitsHit.some((l) => l.kind === 'cpu'), JSON.stringify(cpu.limitsHit));
    assert.match(ended.at(-1)!, /killed by SIGKILL$/);


    const cp = await box.snapshot();
    h = await startHang(box);
    await box.restoreSnapshot(cp.id);
    assert.match(await endOf(h.ctx), /killed by SIGKILL$/);
    assert.equal((await box.exec('info')).exitCode, 0, 'the stubs stay through a rollback');
    await box.dropSnapshot(cp.id);
  });

  it('end a big writer with SIGPIPE when its reader goes', async () => {
    let reason = '';
    await box.registerCommand('flood', async (ctx) => {
      ctx.signal.addEventListener('abort', () => (reason = (ctx.signal.reason as Error).message));
      for (;;) await ctx.stdout.write('line\n'.repeat(10000));
    });
    assert.equal((await box.exec('flood | head -n 1')).stdout, 'line\n');
    await until('the abort', () => reason);
    assert.match(reason, /flood ended before its handler did: killed by SIGPIPE/);
    await box.unregisterCommand('flood');
  });

  it('show the command in ps', async () => {
    const h = await startHang(box);
    const p = (await box.processes()).find((x) => x.pid === h.pid);
    assert.equal(p?.comm, 'hang');
    assert.deepEqual(p?.argv.slice(0, 3), ['/bin/toolbox', 'hostcmd', '/usr/local/bin/hang']);
    await box.kill(h.pid, 9);
    await endOf(h.ctx);
  });

  it('may use the box from the handler: run commands (another host command too), read and write files', async () => {
    const r = await box.exec('nest');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /^\{"argv":\["info","inner"\],"cwd":"\/tmp"/);
    assert.match(r.stdout, /\nh5box\n$/);
    assert.equal(await box.readFile('/tmp/nested', 'utf-8'), 'written by a handler\n');
  });

  it('are registered, registered again and unregistered at run time; calls in progress go on', async () => {
    await box.registerCommand('later', () => 'one\n');
    assert.equal((await box.exec('later')).stdout, 'one\n');
    let finish!: (v: string) => void;
    await box.registerCommand('later', { description: 'Two.', run: () => new Promise<string>((r) => (finish = r)) });
    assert.deepEqual(box.commands().find((c) => c.name === 'later'), { name: 'later', description: 'Two.' });
    const running = box.exec('later');
    await until('the handler', () => finish);
    assert.equal(await box.unregisterCommand('later'), true);
    finish('two\n');
    assert.equal((await running).stdout, 'two\n');
    assert.equal((await box.exec('ls /usr/local/bin/later')).exitCode !== 0, true);
    assert.equal((await box.exec('later')).exitCode, 127);
    const direct = await box.exec(['/bin/toolbox', 'hostcmd', 'later']);
    assert.deepEqual([direct.exitCode, direct.stderr], [127, "later: not a command of this box's host application (any more)\n"]);
    assert.equal(await box.unregisterCommand('later'), false);
  });

  it('go ahead of the image\'s commands of the same name, and not over a file that is not their stub', async () => {
    await box.registerCommand('ls', () => 'host ls\n');
    assert.equal((await box.exec('ls /')).stdout, 'host ls\n');
    await box.unregisterCommand('ls');
    assert.match((await box.exec('ls /')).stdout, /\betc\b/);

    await box.writeFile('/usr/local/bin/taken', '#!/bin/sh\necho mine\n', { mode: 0o755 });
    await assert.rejects(box.registerCommand('taken', () => 0), { code: 'EEXIST' });
    assert.equal(box.commands().some((c) => c.name === 'taken'), false);
    await assert.rejects(box.registerCommand('a/b', () => 0), { code: 'EINVAL' });
    await assert.rejects(box.registerCommand('-x', () => 0), { code: 'EINVAL' });
  });

  it('are listed for a model when they have a description', async () => {
    const notes = await readAgentNotes(box);
    assert.match(notes, /## Commands of the host application\n\n.*\n\n- `info`: Prints what it was called with\.$/);
    assert.doesNotMatch(notes, /`code`/);
    assert.equal(await new AgentToolkit(box).notes(), notes);
  });
});

describe('host commands: their stubs, the filesystem and limits', () => {
  it('a stub is this boot\'s only; written over, it is the user\'s file', async () => {
    const store = new MemoryPersistStore();
    const { box } = await bootBox({ persistStore: store, commands: { ...COMMANDS, mine: () => 'stub\n' } });
    try {
      await box.enablePersistence('hostcmd', ['/']);
      await box.sync();
      assert.equal([...store.records.keys()].some((p) => p.startsWith('/usr/local/bin/')), false, 'no stub persisted');
      const cp = await box.snapshot();
      const { blob } = await box.exportSnapshot(null, { compress: false });

      const { box: fresh, kernel } = bootH5Box();
      await mountImage(kernel, await rootfsImage(false));
      await mountImage(kernel, blob);
      assert.equal((await fresh.exec('ls /usr/local/bin')).stdout, '', 'no stub in an export');
      await fresh.shutdown();

      // A program writes over the stub (O_TRUNC): from then on it is an ordinary file.
      assert.equal((await box.exec('echo "#!/bin/sh" > /usr/local/bin/mine')).exitCode, 0);
      await box.sync();
      assert.equal(new TextDecoder().decode(store.records.get('/usr/local/bin/mine')?.data), '#!/bin/sh\n');
      const cp2 = await box.snapshot();
      await box.remove('/usr/local/bin/mine');
      await box.restoreSnapshot(cp2.id);
      assert.equal(await box.readFile('/usr/local/bin/mine', 'utf-8'), '#!/bin/sh\n', 'in a checkpoint');
      await assert.rejects(box.registerCommand('mine', () => 0), { code: 'EEXIST' });
      await box.unregisterCommand('mine');
      assert.equal(await box.readFile('/usr/local/bin/mine', 'utf-8'), '#!/bin/sh\n', 'unregistering leaves it');
      // Back to before it was written: an ordinary file made since, it goes; the other stubs stay.
      await box.restoreSnapshot(cp.id);
      assert.equal(await box.exists('/usr/local/bin/mine'), false);
      assert.equal((await box.exec('info')).exitCode, 0);
    } finally {
      await box.shutdown();
    }
  });

  it('a name whose place a file takes is skipped at boot, with a warning', async () => {
    const { box, logs } = await bootBox({ commands: {} });
    try {
      await box.writeFile('/usr/local/bin/kept', 'mine\n');
      await box.hostCommands.boot({ kept: () => 0, fine: () => 'fine\n' });
      assert.deepEqual(box.commands(), [{ name: 'fine' }]);
      assert.ok(logs.some((l) => /^warn: host command kept is not registered: a file of the box is at \/usr\/local\/bin\/kept$/.test(l)), logs.join('\n'));
      assert.equal(await box.readFile('/usr/local/bin/kept', 'utf-8'), 'mine\n');
    } finally {
      await box.shutdown();
    }
  });

  it('at most maxCommandCalls calls are in progress; one more fails at once', async () => {
    const { box } = await bootBox({ maxCommandCalls: 2 });
    try {
      const a = await startHang(box);
      const b = await startHang(box);
      const r = await box.exec('hang; echo status=$?');
      assert.equal(r.stdout, 'status=126\n');
      assert.equal(r.stderr, 'hang: too many calls to the host application are in progress; try again later\n');
      await box.kill(a.pid, 9);
      await endOf(a.ctx);
      const c = await startHang(box);
      await box.kill(b.pid, 9);
      await box.kill(c.pid, 9);
      await Promise.all([endOf(b.ctx), endOf(c.ctx)]);
    } finally {
      await box.shutdown();
    }
  });

  it('calls in progress are aborted when the box shuts down', async () => {
    const { box } = await bootBox();
    const h = await startHang(box);
    await box.shutdown();
    assert.equal(await endOf(h.ctx), 'the box was shut down');
  });
});

describe('host commands with BusyBox and bash', { skip: !BUSYBOX && 'needs BusyBox (demo/apps)' }, () => {
  let box: H5Box;
  before(async () => ({ box } = await bootBox({ audit: true }, true)));
  after(() => box.shutdown());

  it('a BusyBox image keeps /bin/toolbox, which runs the stubs', async () => {
    const r = await box.exec('ls -l /bin/toolbox && readlink /bin/sh; x=$(info sub); echo "[$x]"; info | tr a-z A-Z');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /\/bin\/toolbox\n/);
    assert.match(r.stdout, /\[\{"argv":\["info","sub"\]/);
    assert.match(r.stdout, /\{"ARGV":\["INFO"\]/);
  });

  it('timeout(1) ends a call', async () => {
    const r = await box.exec('timeout 1 hang; echo status=$?');
    assert.equal(r.stdout, 'status=124\n');
    assert.match(ended.at(-1)!, /killed by SIGTERM$/);
  });

  it('job control in bash: Ctrl-Z stops the command, fg resumes it, Ctrl-C ends it', { skip: !BASH && 'needs bash' }, async () => {
    let screen = '';
    const term = await box.createCustomTerminal({ cols: 120, rows: 30, onOutput: (d) => (screen += new TextDecoder().decode(d)) });
    const sh = box.run('/bin/bash', ['--norc', '-i'], { terminal: term });
    await until('a prompt', () => /[#$] $/.test(screen));
    term.input('hang\n');
    const ctx = await until('the handler', () => [...hanging.values()].find((c) => c.stdin.isTTY));
    term.input('\x1a');
    await until('the job to stop', () => /Stopped/.test(screen));
    assert.equal(ctx.signal.aborted, false, 'a stopped command is still in progress');
    term.input('fg\n');
    await sleep(200);
    term.input('\x03');
    assert.match(await endOf(ctx), /killed by SIGINT$/);
    term.input('exit\n');
    await sh.exited;
  });

  it('the agent\'s bash tool runs them, and its timeout ends a call', async () => {
    const kit = new AgentToolkit(box, { timeoutMs: 1000 });
    try {
      const ok = await runTool(kit, 'bash', { command: 'cd /tmp && info x | cat' });
      assert.match(ok.content, /\{"argv":\["info","x"\],"cwd":"\/tmp"/);
      // The call's command is the tool call's, as the audit record has it.
      const { cmd } = JSON.parse(ok.content.slice(ok.content.indexOf('{'), ok.content.lastIndexOf('}') + 1));
      assert.ok(cmd < 0, `a command of the shell session: ${cmd}`);
      const toolEnd = await until('the tool-end event', async () => (await box.audit.read({ limit: 100000 })).events.findLast((e) => e.type === 'tool-end'));
      assert.deepEqual((toolEnd as { cmds?: number[] }).cmds, [cmd]);
      const t = await kit.bash('hang');
      assert.equal(t.isError, true);
      assert.match(ended.at(-1)!, /hang ended before its handler did/);
      assert.match((await kit.bash('echo still here')).content, /still here/);
    } finally {
      await kit.close();
    }
  });
});
