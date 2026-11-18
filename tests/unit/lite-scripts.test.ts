// Script files in a lite box (src/lite/shell-hooks.ts, docs/lite.md): their
// `#!` line names the interpreter, as in Linux and bash. A host command or one
// of just-bash's by its last name, `#!/usr/bin/env NAME`, an interpreter that
// is a script itself (to a limit), the shells, no `#!`, an interpreter that is
// not there; run by path, by PATH, with `bash x`; and what reaches the
// interpreter: argv, stdin, environment, directory, an abort, a timeout.

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { WorkerLink } from '../../src/api/link.ts';
import type { HostCommandContext } from '../../src/api/hostcmd.ts';
import type { BootOptions } from '../../src/index.ts';
import { startLite, type LiteBox } from '../../src/lite/box.ts';
import { serveLite } from '../../src/lite/service.ts';
import { shebang } from '../../src/lite/shell-hooks.ts';

const boxes: LiteBox[] = [];
after(() => Promise.all(boxes.map((b) => b.shutdown())));

async function lite(options: BootOptions = {}): Promise<LiteBox> {
  const { port1, port2 } = new MessageChannel();
  serveLite(port2 as never);
  const link = new WorkerLink(port1 as never, { type: 'lite-boot', reason: 'test' }, () => {
    port1.close();
    port2.close();
  });
  await link.ready;
  const box = await startLite(link, options);
  boxes.push(box);
  return box;
}

/** What a host command was called with. */
interface Seen {
  argv: string[];
  stdin: string;
  cwd: string;
  env?: string;
}

/** A box whose host commands `browser` and `node` say how they were called, `script` being the file they were given. */
async function scripted(): Promise<{ box: LiteBox; seen: Seen[] }> {
  const seen: Seen[] = [];
  const record = async (ctx: HostCommandContext) => {
    seen.push({ argv: ctx.argv, stdin: await ctx.stdin.text(), cwd: ctx.cwd, env: ctx.env.STAGE });
    // The interpreter can read the script by the path it was given.
    const script = await ctx.box.readFile(ctx.argv.find((a) => a.startsWith('/') && a !== '/') ?? '/', 'utf-8').catch(() => '');
    return { stdout: `${ctx.name} read ${script.split('\n')[1] ?? ''}\n`, exitCode: Number(ctx.env.CODE ?? 0) };
  };
  const box = await lite({ commands: { browser: record, node: record } });
  const file = (path: string, text: string, mode = 0o755) => box.writeFile(path, text, { mode });
  await file('/skills/demo/scripts/x', '#!/bin/browser run\n# x: the skill\n');
  await file('/skills/demo/scripts/main', '#!/bin/bash\n"$(dirname "$0")/x" from-main\necho "0=$0 1=$1"\n');
  await file('/skills/demo/scripts/plain', '#!/bin/browser run\n# not executable\n', 0o644);
  await file('/root/n.js', '#!/usr/bin/env node\n// n.js\n');
  return { box, seen };
}

describe('lite box: #! lines', () => {
  it('reads the line as Linux does: the interpreter, and the rest as one argument', () => {
    assert.deepEqual(shebang('#!/bin/browser run\nx'), { interpreter: '/bin/browser', arg: 'run' });
    assert.deepEqual(shebang('#! /usr/bin/env  node --flag  \r\n'), { interpreter: '/usr/bin/env', arg: 'node --flag' });
    assert.deepEqual(shebang('#!/bin/sh'), { interpreter: '/bin/sh' });
    assert.equal(shebang('#!  \necho'), null);
    assert.equal(shebang('echo hi\n'), null);
  });

  it('runs a host command named by its last name, with the script and its arguments, by path, ./ and PATH', async () => {
    const { box, seen } = await scripted();
    const r = await box.exec('/skills/demo/scripts/x a "b c"; cd /skills/demo/scripts && ./x; ./main one');
    assert.deepEqual([r.stdout, r.stderr, r.exitCode], ['browser read # x: the skill\n'.repeat(3) + '0=/skills/demo/scripts/main 1=one\n', '', 0]);
    assert.deepEqual(
      seen.map((s) => s.argv),
      [
        ['browser', 'run', '/skills/demo/scripts/x', 'a', 'b c'],
        ['browser', 'run', '/skills/demo/scripts/x'],
        // "$(dirname "$0")/x" in a bash script of the same skill: $0 is the script's path.
        ['browser', 'run', '/skills/demo/scripts/x', 'from-main'],
      ],
    );
    // A script of one's own on PATH, by its name.
    const path = await box.exec('mkdir -p ~/bin && cp /skills/demo/scripts/x ~/bin/tool && chmod +x ~/bin/tool; PATH=~/bin:$PATH; tool q', { cwd: '/root' });
    assert.deepEqual([path.stdout, path.exitCode, seen[3].argv], ['browser read # x: the skill\n', 0, ['browser', 'run', '/root/bin/tool', 'q']]);
  });

  it('passes stdin, the exported environment and the directory, and gives back the exit code', async () => {
    const { box, seen } = await scripted();
    const r = await box.exec('cd /tmp; export STAGE=two; echo piped | /skills/demo/scripts/x; /skills/demo/scripts/x < /root/n.js; CODE=5 /skills/demo/scripts/x; echo "rc=$?"');
    assert.match(r.stdout, /rc=5\n$/);
    assert.deepEqual(
      seen.map(({ stdin, cwd, env }) => [stdin, cwd, env]),
      [
        ['piped\n', '/tmp', 'two'],
        ['#!/usr/bin/env node\n// n.js\n', '/tmp', 'two'],
        ['', '/tmp', 'two'],
      ],
    );
  });

  it('#!/usr/bin/env NAME: NAME, with what follows it as arguments; the shells run it as a shell script', async () => {
    const { box, seen } = await scripted();
    await box.writeFile('/root/flags', '#!/usr/bin/env -S node --inspect=0\n', { mode: 0o755 });
    for (const [name, line] of [['b', '#!/bin/bash'], ['e', '#!/usr/bin/env bash'], ['s', '#!/bin/sh -e'], ['none', '']]) {
      await box.writeFile(`/root/${name}`, `${line}\necho "$0 $# $1"\n`, { mode: 0o755 });
    }
    const r = await box.exec('/root/n.js arg; /root/flags; /root/b 1; /root/e 1 2; /root/s; /root/none x');
    assert.deepEqual(seen.map((s) => s.argv), [
      ['node', '/root/n.js', 'arg'],
      ['node', '--inspect=0', '/root/flags'],
    ]);
    assert.equal(r.stdout, 'node read // n.js\nnode read \n/root/b 1 1\n/root/e 2 1\n/root/s 0 \n/root/none 1 x\n');
    // bash x and sh x read the file as a shell script, whatever its #! says.
    await box.writeFile('/root/both', '#!/bin/browser run\necho "as a shell script: $1"\n');
    assert.equal((await box.exec('bash /root/both 1; sh /root/both 2')).stdout, 'as a shell script: 1\nas a shell script: 2\n');
    assert.equal(seen.length, 2);
  });

  it('an interpreter that is not there, or may not run: bad interpreter, 126', async () => {
    const { box } = await scripted();
    await box.writeFile('/root/py', '#!/usr/bin/env python3\nprint(1)\n', { mode: 0o755 });
    await box.writeFile('/root/gone', '#!/opt/nothing/here -x\n', { mode: 0o755 });
    await box.writeFile('/opt/noexec', '#!/bin/browser\n', { mode: 0o644 });
    await box.writeFile('/root/locked', '#!/opt/noexec\n', { mode: 0o755 });
    const lines: [string, string][] = [];
    for (const script of ['/root/py', '/root/gone', '/root/locked']) {
      const r = await box.exec(`${script}; echo "rc=$?"`);
      lines.push([r.stderr, r.stdout]);
    }
    assert.deepEqual(lines, [
      ['bash: /root/py: /usr/bin/env python3: bad interpreter: No such file or directory\n', 'rc=126\n'],
      ['bash: /root/gone: /opt/nothing/here: bad interpreter: No such file or directory\n', 'rc=126\n'],
      ['bash: /root/locked: /opt/noexec: bad interpreter: Permission denied\n', 'rc=126\n'],
    ]);
    // As before: a script that is not executable is refused by path, and not found on PATH.
    // bash x and source x need no execute bit.
    const plain = await box.exec('/skills/demo/scripts/plain; echo "rc=$?"; bash /skills/demo/scripts/plain && source /skills/demo/scripts/plain && echo read; PATH=/skills/demo/scripts; plain; echo "rc=$?"');
    assert.equal(plain.stdout, 'rc=126\nread\nrc=127\n');
    assert.match(plain.stderr, /^bash: \/skills\/demo\/scripts\/plain: Permission denied\nbash: plain: command not found\n$/);
  });

  it('an interpreter that is a script runs as one, up to four scripts in all', async () => {
    const { box, seen } = await scripted();
    await box.writeFile('/opt/wrap', '#!/usr/bin/env node --flag\n', { mode: 0o755 });
    await box.writeFile('/root/w', '#!/opt/wrap sub\n', { mode: 0o755 });
    await box.writeFile('/opt/shwrap', '#!/bin/sh\necho "wrapped: $0 $*"\n', { mode: 0o755 });
    await box.writeFile('/root/sw', '#!/opt/shwrap x\n', { mode: 0o755 });
    // An interpreter without #!: bash runs the script itself as a shell script (the kernel's ENOEXEC).
    await box.writeFile('/opt/text', 'echo not this\n', { mode: 0o755 });
    await box.writeFile('/root/t', '#!/opt/text\necho the script itself\n', { mode: 0o755 });
    const r = await box.exec('/root/w a; /root/sw b; /root/t');
    assert.equal(r.stdout, 'node read \nwrapped: /opt/shwrap x /root/sw b\nthe script itself\n');
    assert.deepEqual(seen[0].argv, ['node', '--flag', '/opt/wrap', 'sub', '/root/w', 'a']);
    // A chain: /root/l0 → /opt/l1 → /opt/l2 → /opt/l3 → browser is four scripts; with /opt/l4 in it, five.
    for (let i = 1; i <= 4; i++) await box.writeFile(`/opt/l${i}`, `#!${i === 4 ? '/bin/browser' : `/opt/l${i + 1}`}\n`, { mode: 0o755 });
    await box.writeFile('/opt/l3', '#!/bin/browser\n', { mode: 0o755 });
    await box.writeFile('/root/l0', '#!/opt/l1\n', { mode: 0o755 });
    assert.equal((await box.exec('/root/l0 z')).exitCode, 0);
    assert.deepEqual(seen.at(-1)?.argv, ['browser', '/opt/l3', '/opt/l2', '/opt/l1', '/root/l0', 'z']);
    await box.writeFile('/opt/l3', '#!/opt/l4\n', { mode: 0o755 });
    const deep = await box.exec('/root/l0 z');
    assert.deepEqual([deep.stderr, deep.exitCode], ['bash: /opt/l3: /opt/l4: bad interpreter: Too many levels of symbolic links\n', 126]);
  });

  it('ends an interpreter command with its command line: a timeout, an abort', async () => {
    const ended: string[] = [];
    const box = await lite({
      commands: {
        // A builtin's name: the interpreter is the command, not the builtin.
        wait: (ctx) =>
          new Promise<number>((resolve) =>
            ctx.signal.addEventListener('abort', () => {
              ended.push(String((ctx.signal.reason as Error)?.message));
              resolve(1);
            }),
          ),
      },
    });
    await box.writeFile('/root/w', '#!/usr/bin/env wait\n', { mode: 0o755 });
    const timed = await box.exec('/root/w', { timeoutMs: 200 });
    assert.deepEqual([timed.timedOut, timed.exitCode], [true, null]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const aborted = await box.exec('/root/w', { signal: abort.signal });
    assert.deepEqual([aborted.aborted, aborted.exitCode], [true, null]);
    assert.deepEqual(ended.map((m) => m.replace(/^.*: /, '')), ['its command timed out', 'its command was aborted']);
  });
});
