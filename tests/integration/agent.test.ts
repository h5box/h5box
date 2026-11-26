// Box-side tools for AI agents (src/api/exec.ts, src/agent/): exec, a shell
// session that persists across commands, stdin streams and process trees,
// run on the demo's root filesystem image under Node.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box } from '../../src/node/index.ts';
import { ShellSession } from '../../src/agent/shell.ts';
import { Jobs } from '../../src/agent/jobs.ts';
import { AGENT_NOTES, AgentToolkit, readAgentNotes, withAgentNotes } from '../../src/agent/toolkit.ts';
import { runClaudeTool } from '../../src/agent/claude.ts';
import { runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const BUSYBOX = hasApp('busybox');
const BASH = BUSYBOX && hasApp('bash');
const COREUTILS = BUSYBOX && hasApp('coreutils');
/** Tests whose commands need a POSIX shell (the toolbox shell is a small one). */
const POSIX_SH = { skip: !BUSYBOX && 'needs BusyBox (a POSIX shell)' };

async function bootBox(): Promise<H5Box> {
  const { box, kernel } = bootH5Box();
  await mountImage(kernel, await rootfsImage(BUSYBOX));
  return box;
}

/** The processes left in the box besides init. */
async function leftovers(box: H5Box): Promise<string[]> {
  return (await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').map((p) => `${p.pid} ${p.argv.join(' ')}`);
}

describe('exec and process control', () => {
  let box: H5Box;
  before(async () => (box = await bootBox()));
  after(() => box.shutdown());

  it('separates stdout and stderr and reports the exit code', POSIX_SH, async () => {
    await box.createDirectory('/tmp/execdir', { recursive: true });
    const r = await box.exec('pwd; echo "$GREETING"; echo oops >&2; exit 3', { cwd: '/tmp/execdir', env: { GREETING: 'hello there' } });
    assert.deepEqual(
      { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut, truncated: r.truncated },
      { stdout: '/tmp/execdir\nhello there\n', stderr: 'oops\n', exitCode: 3, signal: null, timedOut: false, truncated: false },
    );
  });

  it('runs an argument vector without a shell, looked up on PATH', async () => {
    const r = await box.exec(['echo', 'a  b', '$HOME']);
    assert.equal(r.stdout, 'a  b $HOME\n');
    await assert.rejects(box.exec(['no-such-program']), { code: 'ENOENT' });
  });

  it('gives a program that reads stdin end-of-file, or the given bytes', async () => {
    const t0 = performance.now();
    const r = await box.exec('cat; echo done');
    assert.equal(r.stdout, 'done\n');
    assert.ok(performance.now() - t0 < 5000);
    assert.equal((await box.exec('cat', { stdin: 'line 1\nline 2\n' })).stdout, 'line 1\nline 2\n');
  });

  it('ends the whole process tree at the timeout', POSIX_SH, async () => {
    const r = await box.exec('sleep 30 & sleep 40; echo never', { timeoutMs: 300 });
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
    assert.equal(r.signal, 'SIGTERM');
    assert.equal(r.stdout, '');
    assert.deepEqual(await leftovers(box), []);
  });

  it('sends SIGKILL to what ignores SIGTERM', { skip: !BUSYBOX && 'needs BusyBox (trap)' }, async () => {
    const r = await box.exec('trap "" TERM; echo ready; sleep 30', { timeoutMs: 300, killGraceMs: 300 });
    assert.equal(r.timedOut, true);
    assert.equal(r.signal, 'SIGKILL');
    assert.equal(r.stdout, 'ready\n');
    assert.deepEqual(await leftovers(box), []);
  });

  it('ends the command when the signal aborts', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    const r = await box.exec('sleep 30', { signal: abort.signal });
    assert.equal(r.aborted, true);
    assert.equal(r.timedOut, false);
    assert.equal(r.exitCode, null);
    assert.deepEqual(await leftovers(box), []);
  });

  it('keeps the start and the end of large output, and streams all of it', async () => {
    let streamed = 0;
    const r = await box.exec('seq 1 200000', { maxOutputBytes: 1000, onStdout: (d) => (streamed += d.byteLength) });
    assert.equal(streamed, 1288895);
    assert.equal(r.truncated, true);
    assert.ok(r.stdout.startsWith('1\n2\n3\n'), r.stdout.slice(0, 20));
    assert.ok(r.stdout.endsWith('199999\n200000\n'));
    assert.match(r.stdout, /\n\[\.\.\. 128789\d bytes omitted \.\.\.\]\n/);
    assert.ok(r.stdout.length < 1100);
  });

  it('returns binary output byte for byte', POSIX_SH, async () => {
    const r = await box.exec("printf '\\000\\001\\377\\200abc'", { encoding: 'buffer' });
    assert.deepEqual([...r.stdout], [0, 1, 255, 128, 97, 98, 99]);
    const big = await box.exec('head -c 300000 /dev/urandom', { encoding: 'buffer' });
    assert.equal(big.stdout.byteLength, 300000);
  });

  it('streams stdin to a running program until it is closed', async () => {
    let out = '';
    const p = box.run('/bin/cat', [], { openStdin: true, onStdout: (d) => (out += new TextDecoder().decode(d)) });
    await p.writeStdin('one\n');
    await p.writeStdin(new Uint8Array(200000).fill(0x61));
    await p.writeStdin('\ntwo\n');
    await p.closeStdin();
    assert.equal(await p, 0);
    assert.equal(out, `one\n${'a'.repeat(200000)}\ntwo\n`);
    await assert.rejects(p.writeStdin('late'), { code: 'EPIPE' });
  });

  it('signals a process group and terminates a process tree', POSIX_SH, async () => {
    const p = box.run('/bin/sh', ['-c', 'sleep 30 & sleep 31 & wait']);
    const pid = await p.started;
    for (let i = 0; i < 100 && (await box.processes()).filter((x) => x.pgid === pid).length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    const group = (await box.processes()).filter((x) => x.pgid === pid);
    assert.equal(group.length, 3);
    assert.ok(group.every((x) => x.sid === pid));
    await box.kill(-pid, 9);
    assert.deepEqual(await p.exited, { code: null, signal: 9 });
    await box.terminate(pid);
    assert.deepEqual(await leftovers(box), []);
    await assert.rejects(box.kill(-pid, 15), { code: 'ESRCH' });
  });
});

describe('shell session', { skip: !BUSYBOX && 'needs bash or BusyBox in demo/apps' }, () => {
  let box: H5Box;
  let sh: ShellSession;
  before(async () => {
    box = await bootBox();
    sh = await ShellSession.start(box, { cwd: '/root', timeoutMs: 20000, killGraceMs: 500 });
  });
  after(async () => {
    await sh.close();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('keeps the directory, variables, functions and $? across commands', async () => {
    assert.equal((await sh.run('cd /tmp; export FOO=bar; LOCAL=x; greet() { echo "hi $1"; }; false')).exitCode, 1);
    const r = await sh.run('echo "$?"; pwd; echo "$FOO $LOCAL"; greet you');
    assert.equal(r.output, '1\n/tmp\nbar x\nhi you\n');
    assert.equal(r.exitCode, 0);
  });

  it('separates the streams and also gives them interleaved', async () => {
    const r = await sh.run('echo one; echo two >&2; echo three');
    assert.deepEqual([r.stdout, r.stderr, r.output], ['one\nthree\n', 'two\n', 'one\ntwo\nthree\n']);
    assert.equal((await sh.run('printf "no newline"')).output, 'no newline');
  });

  it('gives commands that read stdin end-of-file', async () => {
    const r = await sh.run('cat; read line || echo "eof $?"');
    assert.equal(r.output, 'eof 1\n');
  });

  it('interrupts a command at its timeout and keeps the session', async () => {
    const r = await sh.run('cd /usr; echo before; sleep 30; echo after', { timeoutMs: 400 });
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, 130);
    assert.equal(r.restarted, null);
    assert.match(r.output, /^before\n/);
    assert.doesNotMatch(r.output, /after/);
    const loop = await sh.run('while :; do :; done', { timeoutMs: 400 });
    assert.equal(loop.exitCode, 130);
    assert.equal((await sh.run('pwd; echo $FOO')).output, '/usr\nbar\n');
  });

  it('ends a command that ignores the interrupt', async () => {
    const r = await sh.run('trap "" INT; echo trapped; sleep 30', { timeoutMs: 400 });
    assert.equal(r.timedOut, true);
    assert.match(r.output, /^trapped\n/);
    assert.equal((await sh.run('trap - INT; echo $FOO')).output, 'bar\n');
  });

  it('leaves the background jobs of a command that times out running', async () => {
    const r = await sh.run('sleep 310 & BG=$!; sleep 30', { timeoutMs: 400 });
    assert.equal(r.timedOut, true);
    assert.equal(r.restarted, null);
    assert.deepEqual(r.ended?.length, 1);
    assert.equal((await sh.run('kill -0 $BG && echo running; kill $BG; wait $BG')).output, 'running\n');
  });

  // ash runs sleep, a BusyBox applet, in the process that would exec it: in the shell itself in the foreground.
  for (const [name, shell, count, skip] of [
    ['bash', undefined, 7, !BASH && 'needs bash'],
    ['BusyBox ash', ['/bin/busybox', 'sh', '-i'], 5, false],
  ] as const) {
    it(`ends everything an aborted command started and keeps the shell (${name})`, { skip }, async () => {
      const own = await ShellSession.start(box, { cwd: '/root', killGraceMs: 500, ...(shell ? { shell: [...shell] } : {}) });
      const other = await ShellSession.start(box, { cwd: '/root' });
      const abort = new AbortController();
      const execAbort = new AbortController();
      try {
        await own.run('cd /tmp; V=kept; f() { echo "f $V"; }; sleep 301 & EARLY=$!');
        await other.run('sleep 302 & THEIRS=$!');
        const exec = box.exec(['sleep', '303'], { signal: execAbort.signal });
        const pid = own.pid;
        // A foreground command, a background job, a grandchild, and three ways to leave the shell.
        const run = own.run('sleep 304 & (sleep 305; echo never) & setsid sleep 306 & (sleep 307 &); nohup sleep 308 >/dev/null 2>&1 & sleep 309', {
          signal: abort.signal,
        });
        // All of them there: one left to init, one in a session of its own.
        const ready = async () => {
          const { pids } = (await box.usage()).groups.reduce((a, b) => (b.id < a.id ? b : a));
          const mine = (await box.processes()).filter((p) => pids.includes(p.pid));
          return mine.length === count && mine.some((p) => p.ppid === 1) && mine.some((p) => p.sid !== pid) ? pids : null;
        };
        let started: number[] | null = null;
        for (let i = 0; i < 500 && !(started = await ready()); i++) await new Promise((r) => setTimeout(r, 20));
        assert.ok(started, 'the command started its processes');
        const t0 = performance.now();
        abort.abort();
        const r = await run;
        const ms = Math.round(performance.now() - t0);
        assert.equal(r.aborted, true);
        assert.equal(r.restarted, null);
        assert.deepEqual(r.ended?.map((p) => p.pid).sort(), [...started].sort());
        const after = await box.processes();
        assert.deepEqual(after.filter((p) => started.includes(p.pid)), [], 'none of them is left, not even as a zombie');
        console.log(`  ${name}: an abort ended ${started.length} processes in ${ms} ms`);
        assert.equal(own.pid, pid);
        const next = await own.run('echo "$? $PWD"; f; kill -0 $EARLY && echo early; jobs | wc -l');
        assert.equal(next.output, '130 /tmp\nf kept\nearly\n1\n', `the next command: ${JSON.stringify({ stdout: next.stdout, stderr: next.stderr })}`);
        assert.equal((await other.run('kill -0 $THEIRS && echo theirs')).output, 'theirs\n');
        assert.ok(after.some((p) => p.argv.join(' ') === 'sleep 303'), "box.exec()'s command is left alone");
        execAbort.abort();
        assert.equal((await exec).aborted, true);
      } finally {
        abort.abort();
        execAbort.abort();
        await own.close();
        await other.close();
      }
    });
  }

  // What stopping a command brings out (its jobs' last words, what the shell says as they end) comes once the
  // command's own mark is in: it is that command's all the same, by the marks, and never the next command's.
  for (const [name, shell, skip] of [
    ['bash', undefined, !BASH && 'needs bash'],
    ['BusyBox ash', ['/bin/busybox', 'sh', '-i'], false],
  ] as const) {
    it(`gives what stopping a command brings out to that command, not to the next (${name})`, { skip }, async () => {
      const own = await ShellSession.start(box, { cwd: '/root', killGraceMs: 2000, ...(shell ? { shell: [...shell] } : {}) });
      const abort = new AbortController();
      try {
        let out = '';
        // A job that, ended, takes a moment before its last words: by then the shell has given the command's mark.
        const run = own.run("(trap 'sleep 0.2; echo last words; exit 0' TERM; echo started; sleep 300) & sleep 301", {
          signal: abort.signal,
          onOutput: (d) => void (out += new TextDecoder().decode(d)),
        });
        for (let i = 0; i < 500 && !out.includes('started'); i++) await new Promise((r) => setTimeout(r, 20));
        abort.abort();
        const r = await run;
        assert.deepEqual([r.aborted, r.restarted], [true, null]);
        assert.match(r.output, /^started\n/);
        assert.match(r.output, /last words\n/);
        assert.equal((await own.run('echo next')).output, 'next\n');
      } finally {
        abort.abort();
        await own.close();
      }
    });

    // Jobs that write without pause: the box serves some of their writes in the same go as the shell's mark. Each
    // abort comes as the command starts, when bash without patches/bash-wait-for-sigint.patch dies of the ^C about
    // once in 200 times.
    it(`gives what its jobs write as the mark comes to the aborted command, not to the next (${name})`, { skip }, async () => {
      const own = await ShellSession.start(box, { cwd: '/root', killGraceMs: 2000, ...(shell ? { shell: [...shell] } : {}) });
      try {
        for (let i = 1; i <= 8; i++) {
          const abort = new AbortController();
          let started = false;
          const run = own.run('yes x >&2 & yes y & yes z >&2 & sleep 300', { signal: abort.signal, onOutput: () => void (started = true) });
          for (let k = 0; k < 500 && !started; k++) await new Promise((r) => setTimeout(r, 20));
          abort.abort();
          const r = await run;
          assert.deepEqual([r.aborted, r.restarted], [true, null], `abort ${i}`);
          const next = await own.run('echo next');
          const got = JSON.stringify({ stdout: next.stdout.slice(0, 40), stderr: next.stderr.slice(0, 40) });
          assert.equal(next.output, 'next\n', `abort ${i}: the next command has ${got}`);
        }
      } finally {
        await own.close();
      }
    });
  }


  it('keeps background jobs across commands', async () => {
    await sh.run('(sleep 0.3; echo from the background) & sleep 30 &');
    const later = await sh.run('sleep 0.6; jobs | wc -l');
    assert.match(later.output, /from the background\n/);
    assert.match(later.output, /\b2\n$|\b1\n$/);
    assert.equal((await sh.run('kill %%; wait; jobs | wc -l')).output.trim(), '0');
  });

  it('starts a new shell when a command ends it, keeping the directory and exported variables', async () => {
    await sh.run('cd /etc; export KEPT=yes; UNEXPORTED=no');
    const r = await sh.run('exit 7');
    assert.equal(r.exitCode, null);
    assert.match(r.restarted ?? '', /exited with code 7.*\/etc.*exported variables/);
    assert.equal((await sh.run('pwd; echo "$KEPT-$UNEXPORTED"')).output, '/etc\nyes-\n');
  });

  it('cuts large output and queues concurrent commands', async () => {
    const big = await sh.run('seq 1 100000', { maxOutputBytes: 2000 });
    assert.equal(big.truncated, true);
    assert.ok(big.stdout.startsWith('1\n2\n') && big.stdout.endsWith('100000\n'));
    const [a, b] = await Promise.all([sh.run('sleep 0.2; echo a'), sh.run('echo b')]);
    assert.deepEqual([a.output, b.output], ['a\n', 'b\n']);
  });

  it('restarts clean', async () => {
    await sh.run('cd /tmp; export GONE=1; sleep 30 &');
    await sh.restart();
    assert.equal((await sh.run('pwd; echo "[$GONE]"; jobs')).output, '/root\n[]\n');
    assert.equal((await box.processes()).filter((p) => p.comm === 'sleep').length, 0);
  });

  it('works with BusyBox ash too', { skip: !BASH && 'bash is the default without it' }, async () => {
    const ash = await ShellSession.start(box, { shell: ['/bin/busybox', 'sh', '-i'], cwd: '/tmp' });
    try {
      await ash.run('cd /etc; X=1');
      assert.equal((await ash.run('pwd; echo $X; cat')).output, '/etc\n1\n');
      const r = await ash.run('sleep 30', { timeoutMs: 300 });
      assert.equal(r.exitCode, 130);
      assert.equal((await ash.run('echo $X')).output, '1\n');
    } finally {
      await ash.close();
    }
  });
});

describe('background jobs', { skip: !BUSYBOX && 'needs BusyBox (a POSIX shell)' }, () => {
  let box: H5Box;
  let jobs: Jobs;
  before(async () => {
    box = await bootBox();
    jobs = new Jobs(box, { cwd: '/tmp' });
  });
  after(async () => {
    await jobs.killAll();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('starts, reads output as it comes, waits and ends a process tree', async () => {
    const job = await jobs.start('pwd; for i in 1 2 3; do echo tick $i; sleep 0.2; done; echo err >&2; sleep 30 & sleep 31');
    assert.equal(job.running, true);
    const first = await jobs.wait(job.id, 300);
    assert.equal(first.running, true);
    assert.match(first.stdout, /^\/tmp\ntick 1\n/);
    const second = await jobs.wait(job.id, 700);
    assert.ok(!second.stdout.includes('tick 1'), 'a read gives only what came since the last');
    assert.match(second.stdout, /tick 3\n$/);
    assert.equal(second.stderr, 'err\n');
    assert.equal(jobs.list().length, 1);
    const ended = await jobs.kill(job.id, 300);
    assert.equal(ended.running, false);
    assert.equal(ended.signal, 'SIGTERM');
    assert.deepEqual(await leftovers(box), []);
  });

  it('reports the exit of a job that ends by itself', async () => {
    const job = await jobs.start('echo done; exit 4');
    const r = await jobs.wait(job.id);
    assert.deepEqual([r.running, r.exitCode, r.stdout], [false, 4, 'done\n']);
    jobs.forget(job.id);
  });
});

describe('agent tools and adapters', { skip: !BUSYBOX && 'needs bash or BusyBox in demo/apps' }, () => {
  let box: H5Box;
  let kit: AgentToolkit;
  before(async () => {
    box = await bootBox();
    kit = new AgentToolkit(box, { cwd: '/root', timeoutMs: 20000, killGraceMs: 500 });
    await box.writeFile('/root/proj/src/main.py', 'import os\n\ndef main():\n    print("hello")\n\nif __name__ == "__main__":\n    main()\n');
    await box.writeFile('/root/proj/src/util.py', 'def helper():\n    return 42\n');
    await box.writeFile('/root/proj/README.md', '# Proj\nSay HELLO.\n');
    await box.writeFile('/root/proj/.git/config', 'hello from git\n');
    await box.writeFile('/root/proj/node_modules/dep/index.js', 'hello from a dependency\n');
    await box.writeFile('/root/proj/data.bin', new Uint8Array([0, 1, 2, 104, 101, 108, 108, 111]));
  });
  after(async () => {
    await kit.close();
    assert.deepEqual(await leftovers(box), []);
    await box.shutdown();
  });

  it('resolves relative paths against the shell\'s directory', async () => {
    await kit.bash('cd /root/proj/src');
    const r = await kit.readFile('main.py', 3, 2);
    assert.deepEqual(r, { content: '     3\tdef main():\n     4\t    print("hello")\n[lines 3-4 of 7; read on with offset 5]', isError: false });
  });

  it('writes, edits and inserts with clear errors', async () => {
    assert.match((await kit.writeFile('/root/proj/new/notes.txt', 'one\ntwo\n')).content, /^Created \/root\/proj\/new\/notes\.txt \(2 lines/);
    const edit = await kit.editFile('/root/proj/new/notes.txt', 'two', 'TWO');
    assert.match(edit.content, /^Replaced 1 occurrence.*\n {5}1\tone\n {5}2\tTWO$/s);
    assert.deepEqual(await kit.editFile('/root/proj/new/notes.txt', 'three', 'x'), {
      content: 'Error: No match: old_str does not occur in /root/proj/new/notes.txt. It must match exactly, whitespace and indentation included.',
      isError: true,
    });
    await kit.writeFile('/root/proj/new/dup.txt', 'a\nb\na\n');
    assert.match((await kit.editFile('/root/proj/new/dup.txt', 'a', 'c')).content, /^Error: Found 2 matches.*lines 1, 3/);
    assert.match((await kit.editFile('/root/proj/new/dup.txt', 'a', 'c', true)).content, /^Replaced 2 occurrences/);
    assert.match((await kit.insertLines('/root/proj/new/dup.txt', 1, 'inserted')).content, /2\tinserted/);
    assert.equal(await box.readFile('/root/proj/new/dup.txt', 'utf-8'), 'c\ninserted\nb\nc\n');
    assert.match((await kit.readFile('/root/proj/data.bin')).content, /^Error: .*binary file/);
    assert.match((await kit.readFile('/root/proj/missing.txt')).content, /^Error: \/root\/proj\/missing\.txt: no such file or directory$/);
  });

  it('lists, globs and greps without .git, node_modules or binary files', async () => {
    const list = await kit.listDir('/root/proj', 2, false);
    assert.match(list.content, /^\/root\/proj:\nREADME\.md {2}\(18 bytes\)\n/);
    assert.match(list.content, /\nsrc\/\nsrc\/main\.py {2}\(/);
    assert.doesNotMatch(list.content, /\.git/);
    assert.equal((await kit.glob('**/*.py', '/root/proj')).content, '/root/proj/src/main.py\n/root/proj/src/util.py');
    assert.equal((await kit.glob('node_modules/**/*.js', '/root/proj')).content, '/root/proj/node_modules/dep/index.js');
    const grep = await kit.grep('hello', { path: '/root/proj', ignoreCase: true });
    assert.equal(grep.content, '/root/proj/README.md:2:Say HELLO.\n/root/proj/src/main.py:4:    print("hello")\n[1 binary or large file(s) skipped]');
    assert.equal((await kit.grep('def \\w+', { path: '/root/proj', glob: '*.py', filesOnly: true })).content, '/root/proj/src/main.py\n/root/proj/src/util.py');
    const ctx = await kit.grep('return', { path: '/root/proj/src/util.py', context: 1 });
    assert.equal(ctx.content, '/root/proj/src/util.py-1-def helper():\n/root/proj/src/util.py:2:    return 42\n--');
    assert.match((await kit.grep('(', {})).content, /^Error: invalid regular expression/);
  });

  it('obeys .gitignore files and leaves hidden files out unless asked', async () => {
    const files: Record<string, string> = {
      '/root/repo/.gitignore': 'build/\n*.log\n!keep.log\n',
      '/root/repo/.git/HEAD': 'needle\n',
      '/root/repo/app.js': 'needle\n',
      '/root/repo/keep.log': 'needle\n',
      '/root/repo/debug.log': 'needle\n',
      '/root/repo/build/out.js': 'needle\n',
      '/root/repo/node_modules/dep/index.js': 'needle\n',
      '/root/repo/.github/workflow.yml': 'needle\n',
      '/root/repo/src/.gitignore': 'generated.js\n',
      '/root/repo/src/generated.js': 'needle\n',
      '/root/repo/src/lib.js': 'needle\n',
      '/root/repo/src/trace.log': 'needle\n',
      '/root/repo/src/.env': 'needle\n',
    };
    for (const [path, text] of Object.entries(files)) await box.writeFile(path, text);
    const found = async (o = {}) => (await kit.grep('needle', { path: '/root/repo', filesOnly: true, ...o })).content.split('\n');
    assert.deepEqual(await found(), ['/root/repo/app.js', '/root/repo/keep.log', '/root/repo/src/lib.js']);
    assert.deepEqual(await found({ hidden: true }), ['/root/repo/app.js', '/root/repo/keep.log', '/root/repo/.github/workflow.yml', '/root/repo/src/.env', '/root/repo/src/lib.js']);
    assert.deepEqual(await found({ noIgnore: true }), [
      '/root/repo/app.js',
      '/root/repo/debug.log',
      '/root/repo/keep.log',
      '/root/repo/build/out.js',
      '/root/repo/src/generated.js',
      '/root/repo/src/lib.js',
      '/root/repo/src/trace.log',
      '/root/repo/node_modules/dep/index.js',
    ]);
    // Rules from above the searched directory apply, up to the repository's root.
    assert.deepEqual(await found({ path: '/root/repo/src' }), ['/root/repo/src/lib.js']);
    // A path asked for by name is searched even if it is ignored.
    assert.deepEqual(await found({ path: '/root/repo/build' }), ['/root/repo/build/out.js']);
    assert.equal((await kit.glob('**/*.js', '/root/repo')).content, '/root/repo/app.js\n/root/repo/src/lib.js');
    assert.equal((await kit.glob('.github/**', '/root/repo')).content, '/root/repo/.github/workflow.yml');
    assert.equal((await kit.glob('**/*.log', '/root/repo', { noIgnore: true })).content, '/root/repo/debug.log\n/root/repo/keep.log\n/root/repo/src/trace.log');
  });

  it('runs Claude\'s tool calls', async () => {
    const call = (id: string, name: string, input: unknown) => runClaudeTool(kit, { type: 'tool_use', id, name, input });
    assert.deepEqual(await call('t1', 'bash', { command: 'cd /root/proj && ls src' }), { type: 'tool_result', tool_use_id: 't1', content: 'main.py\nutil.py' });
    assert.deepEqual(await call('t2', 'bash', { command: 'ls nope' }), {
      type: 'tool_result',
      tool_use_id: 't2',
      // GNU ls when demo/apps has coreutils (tools/userland.mjs), BusyBox's otherwise.
      content: COREUTILS ? "ls: cannot access 'nope': No such file or directory\nExit code 2." : 'ls: nope: No such file or directory\nExit code 1.',
    });
    const view = await call('t3', 'str_replace_based_edit_tool', { command: 'view', path: 'src/util.py', view_range: [2, -1] });
    assert.equal(view?.content, '     2\t    return 42');
    const dir = await call('t4', 'str_replace_based_edit_tool', { command: 'view', path: '/root/proj' });
    assert.match((dir?.content ?? '') as string, /src\/util\.py/);
    assert.deepEqual(await call('t5', 'str_replace_based_edit_tool', { command: 'create', path: 'src/new.py', file_text: 'x = 1\n' }), {
      type: 'tool_result',
      tool_use_id: 't5',
      content: 'File created successfully at: /root/proj/src/new.py',
    });
    const rep = await call('t6', 'str_replace_based_edit_tool', { command: 'str_replace', path: 'src/new.py', old_str: 'x = 1', new_str: 'x = 2' });
    assert.equal(rep?.is_error, undefined);
    const ins = await call('t7', 'str_replace_based_edit_tool', { command: 'insert', path: 'src/new.py', insert_line: 0, insert_text: '# top\n' });
    assert.equal(ins?.is_error, undefined);
    assert.equal(await box.readFile('/root/proj/src/new.py', 'utf-8'), '# top\nx = 2\n');
    const bad = await call('t8', 'str_replace_based_edit_tool', { command: 'str_replace', path: 'src/new.py', old_str: 'zzz', new_str: '' });
    assert.equal(bad?.is_error, true);
    assert.equal((await call('t9', 'str_replace_based_edit_tool', { command: 'view', path: 'src/new.py', view_range: [5, 9] }))?.is_error, true);
    assert.equal(await call('t10', 'my_own_tool', {}), null);
    const restart = await call('t11', 'bash', { restart: true });
    assert.match((restart?.content ?? '') as string, /restarted/);
    assert.equal((await call('t12', 'bash', { command: 'pwd' }))?.content, '/root');
    const slow = await runClaudeTool(kit, { type: 'tool_use', id: 't13', name: 'bash', input: { command: 'sleep 30' } }, { timeoutMs: 300 });
    assert.equal(slow?.is_error, true);
    assert.match((slow?.content ?? '') as string, /did not finish within 0\.3 s and was interrupted\.\nExit code 130\.$/);
  });

  it('runs OpenAI\'s shell and apply_patch calls and generic function calls', async () => {
    const { items, unhandled } = await runOpenAIToolCalls(kit, [
      { type: 'reasoning' },
      { type: 'shell_call', call_id: 'c1', action: { commands: ['cd /root/proj', 'echo out; echo err >&2; true', 'sleep 30', 'echo never'], timeout_ms: 300, max_output_length: 1000 } } as never,
      { type: 'apply_patch_call', call_id: 'c2', operation: { type: 'create_file', path: 'lib/a.txt', diff: '+alpha\n+beta\n' } } as never,
      { type: 'apply_patch_call', call_id: 'c3', operation: { type: 'update_file', path: 'lib/a.txt', diff: '@@\n alpha\n-beta\n+BETA\n' } } as never,
      { type: 'apply_patch_call', call_id: 'c4', operation: { type: 'update_file', path: 'lib/a.txt', diff: ' gamma\n-x\n+y\n' } } as never,
      { type: 'function_call', call_id: 'c5', name: 'read_file', arguments: '{"path":"lib/a.txt"}' } as never,
      { type: 'function_call', call_id: 'c6', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Delete File: lib/a.txt\n*** End Patch' }) } as never,
      { type: 'function_call', call_id: 'c7', name: 'not_ours', arguments: '{}' } as never,
    ]);
    assert.deepEqual(unhandled.map((u) => (u as unknown as { call_id: string }).call_id), ['c7']);
    assert.deepEqual(items[0], {
      type: 'shell_call_output',
      call_id: 'c1',
      max_output_length: 1000,
      output: [
        { stdout: '', stderr: '', outcome: { type: 'exit', exit_code: 0 } },
        { stdout: 'out\n', stderr: 'err\n', outcome: { type: 'exit', exit_code: 0 } },
        { stdout: '', stderr: '\n', outcome: { type: 'timeout' } },
      ],
    });
    assert.deepEqual(items[1], { type: 'apply_patch_call_output', call_id: 'c2', status: 'completed', output: 'Created /root/proj/lib/a.txt' });
    assert.deepEqual(items[2], { type: 'apply_patch_call_output', call_id: 'c3', status: 'completed', output: 'Updated /root/proj/lib/a.txt' });
    assert.equal((items[3] as { status: string }).status, 'failed');
    assert.match((items[3] as { output: string }).output, /^Error: Invalid Context in \/root\/proj\/lib\/a\.txt/);
    assert.deepEqual(items[4], { type: 'function_call_output', call_id: 'c5', output: '     1\talpha\n     2\tBETA' });
    assert.deepEqual(items[5], { type: 'function_call_output', call_id: 'c6', output: 'Deleted /root/proj/lib/a.txt' });
  });

  it('applies a whole patch: moves into a new directory, overwrites, keeps what came before a failure', async () => {
    await box.writeFile('/root/patchy/old/name.txt', 'old content\n');
    await box.writeFile('/root/patchy/dup.txt', 'was here\n');
    await box.writeFile('/root/patchy/gone.txt', 'bye\n');
    await kit.bash('cd /root/patchy');
    const r = await kit.applyPatchText(
      '*** Begin Patch\n*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content\n' +
        '*** Add File: dup.txt\n+new content\n*** Delete File: gone.txt\n*** Update File: dup.txt\n@@\n-not there\n+x\n*** End Patch',
    );
    assert.equal(r.isError, true);
    assert.match(r.content, /^Updated \/root\/patchy\/old\/name\.txt and moved it to \/root\/patchy\/renamed\/dir\/name\.txt\nOverwrote \/root\/patchy\/dup\.txt\nDeleted \/root\/patchy\/gone\.txt\nError: Invalid Context in \/root\/patchy\/dup\.txt/);
    assert.equal(await box.readFile('/root/patchy/renamed/dir/name.txt', 'utf-8'), 'new content\n');
    assert.equal(await box.exists('/root/patchy/old/name.txt'), false);
    assert.equal(await box.readFile('/root/patchy/dup.txt', 'utf-8'), 'new content\n');
    assert.equal(await box.exists('/root/patchy/gone.txt'), false);
  });

  it('reads the box\'s notes for the model', async () => {
    // The image's own (tools/mkrootfs.mjs writes them from tools/userland.mjs); none where there is no file.
    const notes = await readAgentNotes(box);
    assert.match(notes, /^# This machine: h5box\n/);
    assert.equal(await withAgentNotes(box, 'You are helpful.'), `You are helpful.\n\n${notes}\n`);
    assert.equal(await readAgentNotes(box, '/etc/h5box/none.md'), '');
    assert.equal(await withAgentNotes(box, 'You are helpful.', '/etc/h5box/none.md'), 'You are helpful.');
    await box.writeFile(AGENT_NOTES, '# The sandbox\nNo network.\n');
    assert.equal(await withAgentNotes(box, 'You are helpful.\n'), 'You are helpful.\n\n# The sandbox\nNo network.\n');
  });

  it('cuts long output for the model and says how to get the rest', async () => {
    const small = new AgentToolkit(box, { cwd: '/root', maxOutputChars: 2000 });
    try {
      const r = await small.bash('seq 1 100000');
      assert.ok(r.content.length < 2600, String(r.content.length));
      assert.match(r.content, /^1\n2\n3\n/);
      assert.match(r.content, /\n100000\nThe output was cut to its start and end; to see all of it, run the command again with its output sent to a file/);
    } finally {
      await small.close();
    }
  });

  it('describes binary output instead of showing it', async () => {
    const r = await kit.bash('head -c 3000 /dev/urandom');
    assert.match(r.content, /^\[binary output, \d+ characters, not shown/);
  });
});
