// A lite box (src/lite, docs/lite.md) in Node: its page side (LiteBox) and
// its worker's (LiteService) over a MessageChannel, as a page and its worker
// are. Command lines and the shell's limits, deadlines and aborts; files;
// host commands served by the same code as a full box's; a session's state
// between commands; every method of H5Box either there or refused with
// EOPNOTSUPP; a worker that stops answering; the agent's tools on a lite box,
// here and across a connection; h5box's patch of just-bash.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { H5Box } from '../../src/api/h5box.ts';
import { isH5BoxError, WorkerLink, type H5BoxError, type KernelLink } from '../../src/api/link.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { serveToolkit } from '../../src/agent/remote/serve.ts';
import { memoryTransports } from '../../src/agent/remote/transport.ts';
import { AgentToolkit, claudeTools, genericTools, runClaudeTool, runTool, withAgentNotes } from '../../src/agent/index.ts';
import type { BootOptions } from '../../src/index.ts';
import { BoxDisplay } from '../../src/api/display.ts';
import { ignoredOptions, LITE_UNSUPPORTED, LiteBox, startLite } from '../../src/lite/box.ts';
import { liteDisplay } from '../../src/lite/display.ts';
import type { LiteBootMessage } from '../../src/lite/protocol.ts';
import { LiteService, serveLite } from '../../src/lite/service.ts';
import { JUST_BASH_BROWSER, patchJustBash } from '../../src/lite/just-bash-patch.ts';
import { InMemoryFs, type MountableFs } from 'just-bash/browser';

const REASON = 'EOPNOTSUPP: no shared memory for h5box in this page: it is not cross-origin isolated. (test)';
const boxes: LiteBox[] = [];
after(() => Promise.all(boxes.map((b) => b.shutdown())));

/** A lite box whose worker is served on the other end of a MessageChannel. */
async function lite(options: BootOptions = {}, boot: Partial<LiteBootMessage> = {}): Promise<LiteBox> {
  const { port1, port2 } = new MessageChannel();
  serveLite(port2 as never);
  const message: LiteBootMessage = { type: 'lite-boot', reason: REASON, ...boot };
  const link = new WorkerLink(port1 as never, message, () => {
    port1.close();
    port2.close();
  });
  await link.ready;
  const box = await startLite(link, options);
  boxes.push(box);
  return box;
}

/**
 * A lite box whose worker runs in a thread of its own, as in a browser: the page's hang check runs while the
 * shell spins, and the page's clock is not the worker's. `hungMs` is the hang check's HUNG_MS.
 */
async function threadBox(hungMs: number): Promise<LiteBox> {
  const { port1, port2 } = new MessageChannel();
  const [patch, service] = ['just-bash-register.ts', 'service.ts'].map((f) => JSON.stringify(new URL(`../../src/lite/${f}`, import.meta.url).href));
  // A worker thread does not run the modules of --import: it patches just-bash itself.
  const thread = new Worker(`import(${patch}).then(() => import(${service})).then((m) => m.serveLite(require('node:worker_threads').workerData.port))`, {
    eval: true,
    workerData: { port: port2 },
    transferList: [port2 as never],
  });
  const link = new WorkerLink(port1 as never, { type: 'lite-boot', reason: REASON }, () => {
    port1.close();
    void thread.terminate();
  });
  await link.ready;
  const box = new LiteBox(link, link.lite!, [], { hungMs });
  boxes.push(box);
  return box;
}

/** A link to a worker that answers exec only when the test says (`answer`), and everything else at once. */
function heldLink() {
  const held: { resolve: (r: unknown) => void; reject: (err: Error) => void }[] = [];
  const state = { closed: false, failed: false };
  const listeners: ((err: H5BoxError) => void)[] = [];
  const link = {
    call: (method: string) => (method === 'exec' ? new Promise((resolve, reject) => held.push({ resolve, reject })) : Promise.resolve(true)),
    onEvent() {},
    close: async () => void (state.closed = true),
    // As WorkerLink.stop: what is pending fails, the worker is ended, the listeners hear of it.
    stop: (err: H5BoxError) => {
      Object.assign(state, { failed: true, closed: true });
      held.splice(0).forEach((h) => h.reject(err));
      listeners.forEach((l) => l(err));
    },
    onFailure: (l: (err: H5BoxError) => void) => (listeners.push(l), () => {}),
  } as unknown as KernelLink & Pick<WorkerLink, 'stop' | 'onFailure'>;
  const answer = () => held.shift()!.resolve({ stdout: 'ok\n', stderr: '', exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1 });
  return { link, state, answer };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'did not fail',
    (err) => `${err.name} ${err.code}`,
  );

describe('lite box: command lines', () => {
  it("answers a ping at once on the port it came on, while a command line runs (the watch of a box in a frame)", async () => {
    const { port1, port2 } = new MessageChannel();
    serveLite(port2 as never);
    const link = new WorkerLink(port1 as never, { type: 'lite-boot', reason: REASON }, () => {
      port1.close();
      port2.close();
    });
    await link.ready;
    let pongs = 0;
    link.onPong = () => pongs++;
    const box = await startLite(link, {});
    const running = box.exec('sleep 0.3; echo done');
    port1.postMessage({ type: 'ping' });
    await sleep(100);
    assert.equal(pongs, 1);
    assert.equal((await running).stdout, 'done\n');
    await box.shutdown();
  });

  it('runs the shell: pipes, redirections, variables, here-documents, functions, loops', async () => {
    const box = await lite();
    assert.equal(box.mode, 'lite');
    assert.equal(box.reason, REASON);
    const script = [
      "printf 'b\\na\\nb\\n' | sort | uniq -c | sed 's/^ *//' > /tmp/count.txt",
      'cat /tmp/count.txt',
      'X=${MISSING:-default}; echo "$X ${#X}"',
      'arr=(one two three); echo "${arr[1]} ${#arr[@]}"',
      'f() { local n=$1; echo $((n * 2)); }; f 21',
      'for i in 1 2 3; do echo -n "$i "; done; echo',
      'case abc in a*) echo matched;; esac',
      'cat <<EOF\n  kept: $X\nEOF',
      'echo err >&2; false || echo "or $?"',
      'echo $(echo nested) | wc -c',
      '[[ hello =~ l+ ]] && echo "${BASH_REMATCH[0]}"',
    ].join('\n');
    const r = await box.exec(script, { cwd: '/root' });
    assert.equal(r.stdout, '1 a\n2 b\ndefault 7\ntwo 3\n42\n1 2 3 \nmatched\n  kept: default\nor 1\n7\nll\n');
    assert.equal(r.stderr, 'err\n');
    assert.deepEqual([r.exitCode, r.signal, r.timedOut, r.aborted, r.truncated, r.limitsHit], [0, null, false, false, false, []]);
    assert.ok(r.pid > 0 && r.durationMs >= 0);
  });

  it('takes argv without the shell, stdin, the environment, a directory, and gives bytes', async () => {
    const box = await lite();
    assert.equal((await box.exec(['printf', '%s|', 'a b', '$HOME', '*'])).stdout, 'a b|$HOME|*|');
    assert.equal((await box.exec('tr a-z A-Z', { stdin: 'from stdin\n' })).stdout, 'FROM STDIN\n');
    assert.equal((await box.exec('wc -c', { stdin: new TextEncoder().encode('héllo') })).stdout.trim(), '6');
    assert.equal((await box.exec('echo "$GREETING $HOME"; pwd', { env: { GREETING: 'hi' }, cwd: '/tmp' })).stdout, 'hi /root\n/tmp\n');
    assert.equal((await box.exec(['sh', '-c', 'echo $0 $1', 'zero', 'one'])).stdout, 'zero one\n');
    // A variable is the box's whatever its name, as in the full box (K3): not dropped as an object's prototype.
    assert.equal((await box.exec('echo "$__proto__ $constructor"', { env: ['__proto__=p', 'constructor=c'] })).stdout, 'p c\n');
    assert.equal((await box.exec('echo "$__proto__"', { env: JSON.parse('{"__proto__": "q"}') })).stdout, 'q\n');
    const bytes = await box.exec('printf hi', { encoding: 'buffer' });
    assert.ok(bytes.stdout instanceof Uint8Array);
    assert.deepEqual([...bytes.stdout], [104, 105]);
    assert.equal(await failure(box.exec('pwd', { cwd: '/nowhere' })), 'H5BoxError ENOENT');
    assert.equal(await failure(box.exec([])), 'H5BoxError EINVAL');
    // What the box is: its hostname, a root user, no programs of a real system.
    assert.equal((await box.exec('hostname; echo $HOSTNAME; whoami; cd; pwd')).stdout, 'h5box\nh5box\nroot\n/root\n');
    const lost = await box.exec('git status; node -v');
    assert.equal(lost.exitCode, 127);
    assert.match(lost.stderr, /git: command not found/);
  });

  it('keeps the start and end of long output, and hands it over once', async () => {
    const box = await lite();
    const seen: string[] = [];
    const r = await box.exec('seq 1 20000', { maxOutputBytes: 64, onStdout: (d) => seen.push(new TextDecoder().decode(d)) });
    assert.equal(r.truncated, true);
    assert.match(r.stdout, /^1\n2\n[\s\S]*\[\.\.\. \d+ bytes omitted \.\.\.\]\n[\s\S]*19999\n20000\n$/);
    assert.deepEqual(seen, [r.stdout]);
    // The whole output of a command line is bounded too (16 MiB).
    const huge = await box.exec("for i in $(seq 1 20); do printf '%1000000s' x; done | wc -c", { maxOutputBytes: 1000 });
    assert.equal(huge.exitCode, 126);
    assert.match(huge.stderr, /total output size exceeded \(>16777216 bytes\)/);
  });

  it('stops a loop at the shell\'s limits, and a command at its deadline or abort', async () => {
    const box = await lite();
    let t0 = performance.now();
    const spin = await box.exec('while true; do :; done');
    assert.equal(spin.exitCode, 126);
    assert.match(spin.stderr, /too many commands executed \(>100000\)/);
    assert.ok(performance.now() - t0 < 10_000);
    const deep = await box.exec('f() { f; }; f');
    assert.match(deep.stderr, /maximum recursion depth/);
    t0 = performance.now();
    const slow = await box.exec('sleep 10; echo late', { timeoutMs: 300 });
    assert.deepEqual([slow.stdout, slow.stderr, slow.exitCode, slow.signal, slow.timedOut, slow.aborted], ['', '', null, 'SIGTERM', true, false]);
    assert.ok(performance.now() - t0 < 3000, `${Math.round(performance.now() - t0)} ms`);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    // What a command wrote before it was ended does not come back (just-bash drops it).
    const stopped = await box.exec('echo before; sleep 10; echo after', { signal: ac.signal });
    assert.deepEqual([stopped.stdout, stopped.exitCode, stopped.signal, stopped.timedOut, stopped.aborted], ['', null, 'SIGTERM', false, true]);
    const early = new AbortController();
    early.abort();
    assert.equal((await box.exec('echo never', { signal: early.signal })).aborted, true);
  });

  it("keeps a command line's deadline on the monotonic clock: the wall clock stepped ahead ends nothing", async () => {
    const box = await lite();
    const realNow = Date.now; // wall clock: the test moves it
    const running = box.exec('sleep 0.3; echo done', { timeoutMs: 10_000 });
    await sleep(100);
    // Time synchronisation steps the clock as the command line runs: past its deadline, by the wall clock.
    Date.now = () => realNow() + 3_600_000;
    try {
      const r = await running;
      assert.deepEqual([r.stdout, r.stderr, r.exitCode, r.timedOut], ['done\n', '', 0, false]);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('lite box: the patched just-bash', () => {
  it('patches the bundle where its text fits, and fails loudly where it does not', async () => {
    const file = fileURLToPath(import.meta.resolve('just-bash/browser'));
    assert.match(file, JUST_BASH_BROWSER);
    const source = await readFile(file, 'utf8');
    const patched = patchJustBash(source);
    assert.match(patched, /\nvar h5boxHooks=\{\};export\{h5boxHooks\};\n$/);
    // Both patches: the redirection's open, the script file.
    assert.deepEqual(patched.match(/h5boxHooks\.\w+/g), ['h5boxHooks.openFailure', 'h5boxHooks.script']);
    assert.throws(() => patchJustBash(source.replace('catch(l){if(!s)throw l;', 'catch(e){if(!s)throw e;')), /does not fit: its text occurs nowhere\. It is written for just-bash 3\.6\.0/);
    assert.throws(() => patchJustBash(patched), /patched twice/);
  });
});

describe('lite box: files', () => {
  it('reads and writes what the shell sees, with errors by errno', async () => {
    const box = await lite();
    await box.writeFile('/root/new/dir/a.txt', 'from the page\n');
    assert.equal((await box.exec('cat /root/new/dir/a.txt; echo more >> /root/new/dir/a.txt')).stdout, 'from the page\n');
    assert.equal(await box.readFile('/root/new/dir/a.txt', 'utf-8'), 'from the page\nmore\n');
    assert.deepEqual([...(await box.readFile('/root/new/dir/a.txt')).slice(0, 4)], [102, 114, 111, 109]);
    await box.createDirectory('/root/new/sub');
    await box.symlink('dir/a.txt', '/root/new/link');
    assert.deepEqual(await box.readDirectory('/root/new'), [
      { name: 'dir', type: 'directory' },
      { name: 'link', type: 'symlink' },
      { name: 'sub', type: 'directory' },
    ]);
    const st = await box.stat('/root/new/link');
    assert.deepEqual([st.type, st.size, st.mode], ['file', 19, 0o644]);
    await box.chmod('/root/new/dir/a.txt', 0o600);
    assert.equal((await box.stat('/root/new/dir/a.txt')).mode, 0o600);
    await box.rename('/root/new/dir/a.txt', '/root/new/b.txt');
    assert.equal(await box.exists('/root/new/dir/a.txt'), false);
    assert.equal(await box.exists('/root/new/b.txt'), true);
    assert.equal(await failure(box.readFile('/root/none')), 'H5BoxError ENOENT');
    assert.equal(await failure(box.createDirectory('/root/new/sub')), 'H5BoxError EEXIST');
    await box.remove('/root/new', { recursive: true });
    assert.equal(await box.exists('/root/new'), false);
    // The notes for a model are a file of the box.
    assert.match(await box.readFile('/etc/h5box/agent.md', 'utf-8'), /^# This sandbox: a limited shell/);
  });

  it('keeps no more file bytes than limits.fsBytes', async () => {
    const box = await lite({}, { fsBytes: 4096 });
    await box.writeFile('/tmp/small', 'x'.repeat(1000));
    assert.equal(await failure(box.writeFile('/tmp/big', 'x'.repeat(8000))), 'H5BoxError ENOSPC');
    const r = await box.exec("printf '%8000s' x > /tmp/big2; echo not reached");
    assert.deepEqual([r.stdout, r.stderr, r.exitCode], ['', 'bash: ENOSPC: in-memory filesystem byte limit exceeded (4096 bytes)\n', 1]);
  });

  it('a redirection the file system refuses fails only its command, as in bash; the shell goes on', async () => {
    // A home whose skills/ is read-only (a mounted directory's handle says so), as an embedder has it.
    const service = new LiteService({ type: 'lite-boot', reason: REASON }, () => {});
    const skills = new InMemoryFs();
    skills.writeFileSync('/s.sh', 'echo s\n');
    const refuse = async (path: string) => {
      throw new Error(`EROFS: read-only file system, open '${path}'`);
    };
    const readOnly = new Proxy(skills, { get: (fs, name) => (['writeFile', 'appendFile', 'mkdir', 'rm', 'cp', 'mv', 'chmod'].includes(String(name)) ? refuse : Reflect.get(fs, name, fs)) });
    const fs = (service as unknown as { fs: MountableFs }).fs;
    await fs.mkdir('/home/user/skills', { recursive: true });
    fs.mount('/home/user/skills', readOnly);
    const run = (command: string, env: Record<string, string> = { HOME: '/home/user' }) =>
      service.exec({ id: 1, command, cwd: '/', env, deadline: Date.now() + 10_000, timeoutMs: 10_000, maxOutputBytes: 1 << 20, state: true }); // wall clock: the protocol's deadline
    const r = await run('export A=1; cd; echo x > skills/f; echo "rc=$?"; echo y >> ~/skills/s.sh || echo fallback; cat skills/s.sh 2>&1 > skills/g; B=2');
    // The words go where fd 2 is when the redirection fails: after 2>&1, to stdout.
    assert.equal(r.stdout, 'rc=1\nfallback\nbash: skills/g: Read-only file system\n');
    assert.equal(r.stderr, 'bash: skills/f: Read-only file system\nbash: /home/user/skills/s.sh: Read-only file system\n');
    assert.deepEqual([r.exitCode, r.cwd, r.vars?.A, r.vars?.B, r.vars?.HOME], [0, '/home/user', '1', '2', '/home/user']);
    // Commands that write report it themselves, as before.
    assert.match(String((await run('touch ~/skills/t; mkdir ~/skills/d')).stderr), /^touch: .*EROFS[\s\S]*mkdir: .*EROFS/);
  });

  it('a command line that fails as a whole leaves a session where it was before it', async () => {
    const box = await lite({}, { fsBytes: 4096 });
    const sh = box.openShell({ cwd: '/root' });
    await sh.run('export A=1; cd /tmp');
    // A redirection that fills the file system as it writes ends the command line.
    const full = await sh.run("export B=2; cd /; printf '%8000s' x > /tmp/big; echo not reached");
    assert.deepEqual([full.stdout, full.exitCode], ['', 1]);
    assert.match(full.stderr, /ENOSPC/);
    assert.equal((await sh.run('echo "$A [$B] $HOME"; pwd')).stdout, '1 [] /root\n/tmp\n');
    // The agent's bash tool is such a session.
    const kit = new AgentToolkit(box, { cwd: '/root' });
    const bash = (command: string) => runTool(kit, 'bash', { command });
    await bash('export STAGE=one; cd /tmp');
    assert.match((await bash("printf '%8000s' x > /tmp/big")).content, /ENOSPC[\s\S]*Exit code 1/);
    assert.deepEqual(await bash('echo "$STAGE $HOME $PWD"'), { content: 'one /root /tmp', isError: false });
    await kit.close();
  });
});

describe('lite box: host commands', () => {
  it('runs them with argv, environment, directory and stdin, as a full box does', async () => {
    const calls: unknown[] = [];
    const box = await lite({
      commands: {
        echo2: (ctx) => {
          calls.push({ argv: ctx.argv, cwd: ctx.cwd, env: ctx.env.ONLY, pid: ctx.pid === ctx.cmd, box: ctx.box === box2(), tty: ctx.stdout.isTTY });
          return `${ctx.argv.slice(1).join('+')}\n`;
        },
        upper: { description: 'Upper-cases stdin', run: async (ctx) => (await ctx.stdin.text()).toUpperCase() },
        code: (ctx) => Number(ctx.argv[1]),
        both: () => ({ stdout: 'out\n', stderr: 'err\n', exitCode: 4 }),
        boom: () => {
          throw Object.assign(new Error('it broke'), { exitCode: 9 });
        },
        writes: async (ctx) => {
          await ctx.stdout.write('one ');
          await ctx.stderr.write(new TextEncoder().encode('two\n'));
          await ctx.stdout.write('three\n');
        },
      },
    });
    let theBox: LiteBox | null = box;
    function box2() {
      return theBox;
    }
    const r = await box.exec('export ONLY=yes; cd /tmp; echo2 a "b c"; echo in | upper; code 7; echo "rc=$?"; both; echo "rc=$?"; boom; echo "rc=$?"; writes; X=$(echo2 sub); echo "[$X]"');
    assert.equal(r.stdout, 'a+b c\nIN\nrc=7\nout\nrc=4\nrc=9\none three\n[sub]\n');
    assert.equal(r.stderr, 'err\nboom: it broke\ntwo\n');
    assert.deepEqual(calls[0], { argv: ['echo2', 'a', 'b c'], cwd: '/tmp', env: 'yes', pid: true, box: true, tty: false });
    assert.deepEqual(box.commands(), [
      { name: 'echo2' },
      { name: 'upper', description: 'Upper-cases stdin' },
      { name: 'code' },
      { name: 'both' },
      { name: 'boom' },
      { name: 'writes' },
    ]);
    theBox = null;
    // Registered and taken away while the box runs.
    await box.registerCommand('later', () => 'later\n');
    assert.equal((await box.exec('later')).stdout, 'later\n');
    assert.equal(await box.unregisterCommand('later'), true);
    assert.equal((await box.exec('later')).exitCode, 127);
  });

  it('ends a call when its command ends, and refuses more calls than maxCommandCalls', async () => {
    const reasons: string[] = [];
    let release = (): void => {};
    const box = await lite({
      maxCommandCalls: 1,
      commands: {
        hang: (ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener('abort', () => {
              reasons.push(`${(ctx.signal.reason as { code?: string }).code}: ${(ctx.signal.reason as Error).message}`);
              resolve();
            });
          }),
        hold: () => new Promise<string>((resolve) => (release = () => resolve('held\n'))),
      },
    });
    const r = await box.exec('hang', { timeoutMs: 200 });
    assert.equal(r.timedOut, true);
    for (let i = 0; i < 50 && reasons.length === 0; i++) await new Promise((res) => setTimeout(res, 10));
    assert.deepEqual(reasons, ['ECANCELED: hang ended before its handler did: its command timed out']);
    const first = box.exec('hold');
    await new Promise((res) => setTimeout(res, 100));
    const second = await box.exec('hold');
    assert.equal(second.exitCode, 126);
    assert.equal(second.stderr, 'hold: too many calls to the host application are in progress; try again later\n');
    release();
    assert.equal((await first).stdout, 'held\n');
  });
});

describe('lite box: what it has not', () => {
  it('has each of H5Box\'s methods, or refuses it with EOPNOTSUPP', async () => {
    const box = await lite();
    const methods = Object.getOwnPropertyNames(H5Box.prototype).filter((n) => n !== 'constructor' && typeof (H5Box.prototype as never)[n] === 'function');
    const own = Object.getOwnPropertyNames(LiteBox.prototype);
    // H5Box's private methods are not part of its API.
    const missing = methods.filter((n) => !own.includes(n) && !['onEvent', 'earlyOf', 'mountDirectory', 'mountVolume', 'serveVolume', 'watchLeaving', 'watchVolumes'].includes(n));
    assert.deepEqual(missing, []);
    for (const name of LITE_UNSUPPORTED) {
      const method = (box as unknown as Record<string, () => unknown>)[name];
      let how: string;
      try {
        const r = method.call(box);
        how = r instanceof Promise ? await failure(r) : 'returned';
      } catch (err) {
        how = `throws ${(err as { code?: string }).code}`;
      }
      assert.ok(how === 'H5BoxError EOPNOTSUPP' || how === 'throws EOPNOTSUPP', `${name}: ${how}`);
    }
    // Directories only (lite-mount.test.ts).
    await assert.rejects(box.mount('/mnt', { kind: 'opfs' } as never), (err: Error) => isH5BoxError(err, 'EOPNOTSUPP') && /a lite box mounts directories only/.test(err.message));
    // Nor a volume: its layers need the kernel (docs/volumes.md).
    const store = { list: async () => [], get: async () => null, put: async () => {}, delete: async () => {} };
    await assert.rejects(box.mount('/root', { type: 'volume', store, key: 'k' }), (err: Error) => isH5BoxError(err, 'EOPNOTSUPP') && /^EOPNOTSUPP: a lite box cannot read a volume/.test(err.message));
    assert.throws(() => box.run('/bin/sh'), (err: Error) => isH5BoxError(err, 'EOPNOTSUPP'));
    // As a box booted without an audit record.
    assert.equal(box.audit.enabled, false);
    assert.equal(await box.audit.note({ type: 'x' }), 0);
    assert.equal(await failure(box.audit.read()), 'H5BoxError EOPNOTSUPP');
    assert.equal(box.portalUrl, null);
  });

  it('persistStorage(): asks where its storage is (its frame, through the link; else this page), as a full box does', async () => {
    const { link } = heldLink();
    const asked: string[] = [];
    link.persist = async () => (asked.push('persist'), false);
    assert.equal(await new LiteBox(link, { reason: REASON, commands: [] }).persistStorage(), false);
    assert.deepEqual(asked, ['persist']);
    // This page's, where there is no navigator.storage (Node here; a page that is not a secure context): a rejection, not a throw.
    const { link: own } = heldLink();
    const asking = new LiteBox(own, { reason: REASON, commands: [] }).persistStorage();
    await assert.rejects(asking, { code: 'EOPNOTSUPP', message: /no navigator\.storage/ });
  });

  it('names the boot options it does not honor', () => {
    assert.deepEqual(ignoredOptions({}), []);
    assert.deepEqual(ignoredOptions({ fallback: 'lite', hostname: 'x', commands: {}, limits: { fsBytes: 1 }, jsExecutables: false }), []);
    assert.deepEqual(ignoredOptions({ rootfs: '/r.h5img', trace: true, network: { fetch: true }, audit: true, limits: { memoryBytes: 1, tasks: 2, fsFiles: 3 } }), [
      'rootfs',
      'network',
      'audit',
      'trace',
      'limits.memoryBytes',
      'limits.tasks',
      'limits.fsFiles',
    ]);
  });

  it('does not take a worker that runs a long command line for hung: one waiting behind it ends timed out', async () => {
    const box = await threadBox(50);
    const t0 = performance.now();
    // Spins until the shell's command limit, far longer than the next one's deadline and the check's 50 ms.
    const long = box.exec('while true; do :; done', { timeoutMs: 30_000 });
    const short = await box.exec('echo never', { timeoutMs: 10 });
    const spun = await long;
    assert.ok(performance.now() - t0 > 100, `the loop ended after only ${Math.round(performance.now() - t0)} ms`);
    assert.deepEqual([short.stdout, short.exitCode, short.signal, short.timedOut, short.aborted], ['', null, 'SIGTERM', true, false]);
    assert.equal(spun.exitCode, 126);
    assert.match(spun.stderr, /too many commands executed/);
    // Not failed: the box goes on.
    assert.equal((await box.exec('echo still here')).stdout, 'still here\n');
    // A session's command that ran out of time while it waited keeps the session where it was.
    const sh = box.openShell({ cwd: '/tmp', env: { KEEP: 'k' } });
    const busy = box.exec('while true; do :; done', { timeoutMs: 30_000 });
    assert.equal((await sh.run('cd /; KEEP=lost', { timeoutMs: 10 })).timedOut, true);
    await busy;
    assert.equal((await sh.run('pwd; echo $KEEP')).stdout, '/tmp\nk\n');
  });

  it('keeps its hang check on a clock that does not jump: the wall clock set an hour ahead fails nothing', async () => {
    const box = await threadBox(50);
    const realNow = Date.now; // wall clock: the test moves it
    const a = box.exec('sleep 0.4; echo a', { timeoutMs: 5000 });
    const b = box.exec('sleep 0.2; echo b', { timeoutMs: 5000 });
    await sleep(50);
    // This page's wall clock (not the worker's) jumps ahead, as a resumed machine's may: by Date.now(), every
    // deadline is long past when b is answered and the check is armed again.
    Date.now = () => realNow() + 3_600_000;
    try {
      assert.equal((await b).stdout, 'b\n');
      const ra = await a;
      assert.deepEqual([ra.stdout, ra.exitCode, ra.timedOut], ['a\n', 0, false]);
      // Sent now, its deadline is an hour beyond the worker's clock: the worker still gives it no more than its 200 ms.
      const t0 = performance.now();
      const capped = await box.exec('sleep 5', { timeoutMs: 200 });
      assert.equal(capped.timedOut, true);
      assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
    } finally {
      Date.now = realNow;
    }
    assert.equal((await box.exec('echo still here')).stdout, 'still here\n');
  });

  it('looks twice before it takes the worker for hung: an answer in between keeps the box', async () => {
    const { link, state, answer } = heldLink();
    const box = new LiteBox(link, { reason: REASON, commands: [] }, [], { hungMs: 50 });
    // Due 10 ms + 50 ms from now: overdue at the first look, decided at the second, 50 ms later.
    const r = box.exec('true', { timeoutMs: 10 });
    await sleep(85);
    assert.equal(state.failed, false);
    answer();
    assert.equal((await r).stdout, 'ok\n');
    await sleep(100);
    assert.deepEqual(state, { closed: false, failed: false });
    assert.equal(await box.exists('/x'), true);
    // And the check starts afresh for the next one.
    const next = box.exec('true', { timeoutMs: 10 });
    await sleep(20);
    answer();
    assert.equal((await next).exitCode, 0);
    assert.equal(state.failed, false);
  });

  it('fails for good when no command line in flight is answered at both looks', async () => {
    const { link, state } = heldLink();
    const box = new LiteBox(link, { reason: REASON, commands: [] }, [], { hungMs: 50 });
    // The embedder hears of it too, not only from its calls (as with a box whose frame went away).
    const heard: string[] = [];
    box.onFailure((err) => heard.push(`${err.code} ${err.message}`));
    const t0 = performance.now();
    const first = assert.rejects(box.exec('while :; do :; done', { timeoutMs: 20 }), /stopped responding/);
    const second = assert.rejects(box.exec('sleep 1', { timeoutMs: 200 }), /stopped responding/);
    await Promise.all([first, second]);
    // Not at the first one's deadline: at the latest one's, plus 50 ms to the first look, plus 50 ms to the second.
    const ms = performance.now() - t0;
    assert.ok(ms >= 290 && ms < 2000, `${ms} ms`);
    assert.deepEqual(state, { closed: true, failed: true });
    await assert.rejects(box.readFile('/x'), (err: Error) => isH5BoxError(err, 'EIO') && /stopped responding and was shut down/.test(err.message));
    assert.deepEqual(heard, ['EIO the lite box stopped responding and was shut down (no command line in flight was answered within 0.1 s of its deadline); boot a new one']);
    await box.shutdown();
  });
});

describe('lite box: sessions and the agent tools', () => {
  it('a session keeps the directory and variables between commands, not functions', async () => {
    const box = await lite();
    const sh = box.openShell({ cwd: '/root', env: { START: 's' } });
    await sh.run('mkdir -p /tmp/w && cd /tmp/w && export E=1 && N=2 && f() { echo fn; }');
    const r = await sh.run('pwd; echo "$START $E $N"; f');
    assert.deepEqual([r.stdout, r.stderr, r.exitCode, r.restarted], ['/tmp/w\ns 1 2\n', 'bash: f: command not found\n', 127, null]);
    assert.equal(r.output, '/tmp/w\ns 1 2\nbash: f: command not found\n');
    assert.equal(await sh.cwd(), '/tmp/w');
    const slow = await sh.run('cd /; sleep 5', { timeoutMs: 100 });
    assert.equal(slow.timedOut, true);
    await sh.restart();
    assert.equal((await sh.run('pwd; echo "[$E]"')).stdout, '/root\n[]\n');
    // One command at a time, in order.
    const order = await Promise.all([sh.run('sleep 0.1; echo a'), sh.run('echo b')]);
    assert.deepEqual(order.map((o) => o.stdout), ['a\n', 'b\n']);
    await sh.close();
    await assert.rejects(sh.run('echo'), /closed/);
  });

  it('runs the agent tools, tells the model what it is, and offers no checkpoints', async () => {
    const box = await lite({ commands: { 'ask-user': { description: 'Asks the user: ask-user QUESTION', run: () => 'yes\n' } } });
    const kit = new AgentToolkit(box, { cwd: '/root', checkpoints: true, timeoutMs: 20000 });
    assert.equal(kit.mode, 'lite');
    assert.equal(kit.offersCheckpoints, false);
    assert.deepEqual(genericTools(kit).map((t) => t.name), ['bash', 'read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep']);
    assert.deepEqual(claudeTools({ checkpoints: kit }).map((t) => t.name), ['bash', 'str_replace_based_edit_tool']);
    const bash = (command: string) => runTool(kit, 'bash', { command });
    assert.deepEqual(await bash('mkdir -p proj && cd proj && export STAGE=two && echo ok'), { content: 'ok', isError: false });
    assert.deepEqual(await runTool(kit, 'write_file', { path: 'app.py', content: 'print("hi")\n' }), { content: 'Created /root/proj/app.py (1 lines, 12 bytes).', isError: false });
    assert.deepEqual(await bash('echo $STAGE; cat app.py | wc -l; ask-user ok?; ls nothing'), {
      content: 'two\n1\nyes\nls: nothing: No such file or directory\nExit code 2.',
      isError: false,
    });
    assert.match((await runTool(kit, 'grep', { pattern: 'hi', path: '/root/proj' })).content, /app\.py:1:print\("hi"\)/);
    assert.match((await runTool(kit, 'glob', { pattern: '**/*.py' })).content, /\/root\/proj\/app\.py/);
    const edit = await runClaudeTool(kit, { type: 'tool_use', id: 't', name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: 'app.py', old_str: 'hi', new_str: 'hello' } });
    assert.match(String(edit?.content), /^Replaced 1 occurrence/);
    assert.equal((await runTool(kit, 'checkpoint', {})).content, 'Error: unknown tool checkpoint');
    assert.equal(await failure(kit.jobs.start('sleep 1')), 'H5BoxError EOPNOTSUPP');
    const notes = await withAgentNotes(kit, 'System.');
    assert.match(notes, /^System\.\n\n# This sandbox: a limited shell\n/);
    assert.match(notes, /Commands: alias, awk, base64, basename, bash, cat, /);
    assert.match(notes, /Not available: git, python, node/);
    assert.match(notes, /## Commands of the host application[\s\S]*`ask-user`: Asks the user/);
    await kit.close();
  });

  it('reads an image for the model as a full box does, here and across a connection', async () => {
    const box = await lite();
    const png = new Uint8Array(await readFile(new URL('../images/png-pillow-rgba.png', import.meta.url)));
    await box.writeFile('/root/shot.png', png);
    const kit = new AgentToolkit(box, { cwd: '/root' });
    const expected = { content: '/root/shot.png: a PNG image, 37x23 pixels, 421 bytes. The image is attached.', isError: false, images: [{ mimeType: 'image/png', data: png, width: 37, height: 23 }] };
    assert.deepEqual(await runTool(kit, 'read_file', { path: 'shot.png' }), expected);
    const hub = new ToolkitHub({ authenticate: () => 'user' });
    const page = serveToolkit(kit, () => {
      const [a, b] = memoryTransports();
      void hub.accept(b).catch(() => {});
      return a;
    });
    try {
      assert.deepEqual(await runTool(await hub.toolkit('user'), 'read_file', { path: 'shot.png' }), expected);
    } finally {
      await page.close();
      hub.close();
      await kit.close();
    }
  });

  it('serves the agent tools across a connection, without jobs, checkpoints or the audit record', async () => {
    const box = await lite();
    const kit = new AgentToolkit(box, { cwd: '/root' });
    const hub = new ToolkitHub({ authenticate: (c) => (c === 'good' ? 'user' : false) });
    const page = serveToolkit(kit, () => {
      const [a, b] = memoryTransports();
      void hub.accept(b).catch(() => {});
      return a;
    }, { credential: 'good', allow: { tools: ['exec', 'shell', 'jobs', 'read', 'write', 'search', 'snapshot', 'audit'] } });
    try {
      const remote = await hub.toolkit('user');
      assert.equal(remote.mode, 'lite');
      assert.deepEqual([...remote.tools], ['exec', 'shell', 'read', 'write', 'search']);
      assert.deepEqual(await remote.bash('cd /tmp && echo far'), { content: 'far', isError: false });
      assert.deepEqual(await remote.bash('pwd'), { content: '/tmp', isError: false });
      await remote.upload('/root/up.bin', new Uint8Array([1, 2, 3]));
      assert.deepEqual([...(await box.readFile('/root/up.bin'))], [1, 2, 3]);
      assert.deepEqual([...(await remote.readBytes('/root/up.bin'))], [1, 2, 3]);
      assert.match(await remote.notes(), /a limited shell/);
      const shell = await remote.openShell({ cwd: '/root' });
      assert.equal((await shell.run('export Q=1; echo $Q')).stdout, '1\n');
      await remote.close();
    } finally {
      await page.close();
      hub.close();
      await kit.close();
    }
  });
});

describe('lite box: box.display (src/lite/display.ts)', () => {
  it('answers each call as box.display does without a kernel: the same errors (EOPNOTSUPP, its words), the same returns', async () => {
    const lite = liteDisplay() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const full = new BoxDisplay(null, () => ({})) as unknown as Record<string, (...args: unknown[]) => unknown>;
    // Every public method of BoxDisplay's (the private ones are its own business).
    const own = new Set(['constructor', 'call', 'watch', 'watchApps', 'watchOperator', 'watchFileAsks', 'change']);
    assert.deepEqual(Object.keys(lite).sort(), Object.getOwnPropertyNames(BoxDisplay.prototype).filter((n) => !own.has(n)).sort());
    const outcome = async (f: (...args: unknown[]) => unknown, args: unknown[]) => {
      const r = f(...args);
      if (!(r instanceof Promise)) return typeof r === 'function' ? 'a function' : r;
      return r.then(
        (v) => ({ value: v }),
        (e: H5BoxError) => ({ name: e.name, code: e.code, errno: e.errno, message: e.message, h5box: isH5BoxError(e) }),
      );
    };
    for (const name of Object.keys(lite)) {
      const args = name.startsWith('on') ? [() => {}] : name === 'answerFile' ? [{ ask: 1 }] : name === 'fileAskGone' ? [1] : [];
      const got = await outcome(lite[name], args);
      assert.deepEqual(got, await outcome(full[name].bind(full), args), name);
      if (!name.startsWith('on') && !['answerLink', 'answerFile', 'fileAskGone', 'deliver', 'deliverApps', 'deliverOperator', 'remove'].includes(name)) {
        assert.deepEqual([(got as { code: string }).code, (got as { h5box: boolean }).h5box], ['EOPNOTSUPP', true], name);
      }
    }
  });
});
