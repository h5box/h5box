// h5box's command line (bin/h5box.mjs, which runs src/cli/main.ts here) as a program. Without a terminal its stdout is
// the command's alone and stdin reaches the command as it is; its exit status is the command's, 128 + a signal, 127
// (not found), 126 (cannot run) or 2 (h5box's own error); the options reach the box. With a terminal (script(1)'s) the
// terminal is raw while the command runs and as it was after, however h5box ends. tests/integration/npm-build.test.ts
// runs the built one (node/cli.js).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const CLI = join(import.meta.dirname, '../../bin/h5box.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'h5box-cli-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function h5box(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: tmp, encoding: 'utf8', input: '', timeout: 60_000, ...options });
}

/** h5box started, its stdout read until `ready` is in it; then `signal` to it: its exit code. */
async function signalled(args: string[], signal: NodeJS.Signals): Promise<{ code: number | null; stdout: string }> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: tmp, stdio: ['pipe', 'pipe', 'inherit'] });
  let stdout = '';
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (data: Buffer) => {
      stdout += data;
      if (stdout.includes('ready')) resolve();
    });
    child.on('exit', () => reject(new Error(`h5box ended before it was ready: ${stdout}`)));
  });
  child.kill(signal);
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const code = await exited;
  clearTimeout(timer);
  child.stdout.destroy();
  return { code, stdout };
}

describe('h5box without a terminal: pipes', () => {
  it('writes the command\'s stdout alone, and its stderr apart', () => {
    let r = h5box(['sh'], { input: 'echo hi\n' });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'hi\n', '']);
    r = h5box(['sh', '-c', 'echo out; cat /nonexistent; echo more']);
    assert.equal(r.stdout, 'out\nmore\n');
    assert.match(r.stderr, /nonexistent/);
    assert.ok(!r.stdout.includes('\r') && !r.stderr.includes('\r'));
  });

  it('gives stdin to the command as it is, and the command\'s stdout back as it is', () => {
    const data = randomBytes(3 << 20);
    const r = spawnSync(process.execPath, [CLI, 'cat'], { cwd: tmp, input: data, maxBuffer: 16 << 20, timeout: 60_000 });
    assert.equal(r.status, 0, String(r.stderr));
    assert.ok(r.stdout.equals(data), 'the same bytes');
  });

  it('sends SIGPIPE to the command when its reader is gone', () => {
    const sh = spawnSync('sh', ['-c', `"$0" "$1" yes | head -n 2; :`, process.execPath, CLI], { cwd: tmp, encoding: 'utf8', timeout: 60_000 });
    assert.equal(sh.status, 0);
    assert.equal(sh.stdout, 'y\ny\n');
  });

  it('ends as on SIGPIPE when its stderr\'s reader is gone, and still keeps --volume\'s files', () => {
    const dir = join(tmp, 'volume-epipe');
    const status = join(tmp, 'epipe-status');
    const script = `{ "$0" "$1" --volume "$2:/data" sh -c 'echo kept > /data/f; echo first; while :; do echo more >&2; done'; echo $? > "$3"; } 2>&1 | head -n 1`;
    const sh = spawnSync('sh', ['-c', script, process.execPath, CLI, dir, status], { cwd: tmp, encoding: 'utf8', timeout: 60_000 });
    assert.equal(sh.stdout, 'first\n');
    assert.equal(readFileSync(status, 'utf8'), '141\n');
    assert.equal(h5box(['--volume', `${dir}:/data`, 'cat', '/data/f']).stdout, 'kept\n');
  });

  it('says so and ends with 2 when its stdout cannot be written (a full disk)', () => {
    const full = openSync('/dev/full', 'w');
    try {
      const r = spawnSync(process.execPath, [CLI, 'yes'], { cwd: tmp, encoding: 'utf8', stdio: ['pipe', full, 'pipe'], timeout: 60_000 });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /^h5box: cannot write to stdout: ENOSPC\n/);
    } finally {
      closeSync(full);
    }
  });
});

describe('h5box: its exit status', () => {
  it('is the command\'s, or 128 + the signal that ended it', () => {
    assert.equal(h5box(['sh', '-c', 'exit 3']).status, 3);
    assert.equal(h5box(['sh', '-c', 'kill -TERM $$']).status, 143);
    assert.equal(h5box(['true']).status, 0);
    assert.equal(h5box(['false']).status, 1);
  });

  it('is 127 for a command not found, 126 for one that cannot run', () => {
    const dir = join(tmp, 'progs');
    mkdirSync(dir);
    writeFileSync(join(dir, 'plain'), 'echo hi\n', { mode: 0o644 });
    writeFileSync(join(dir, 'junk'), Buffer.from([0x67, 0, 1, 2]), { mode: 0o755 });
    let r = h5box(['nosuch']);
    assert.deepEqual([r.status, r.stderr], [127, 'h5box: nosuch: command not found\n']);
    r = h5box(['/bin/nosuch']);
    assert.equal(r.status, 127, r.stderr);
    r = h5box(['--copy', `${dir}:/work`, '/work/plain']);
    assert.deepEqual([r.status, r.stderr], [126, 'h5box: /work/plain: permission denied\n']);
    assert.equal(h5box(['--copy', `${dir}:/work`, '/work/junk']).status, 126);
  });

  it('is 2 for what h5box cannot do: options, files, a directory', () => {
    for (const args of [['--bogus'], ['--mount'], ['--rootfs', join(tmp, 'none.h5img')], ['--mount', `${join(tmp, 'none')}:/w`, 'true'], ['--cwd', '/nonexistent', 'true'], ['--cwd', 'rel']]) {
      const r = h5box(args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /^h5box: /);
      assert.equal(r.stdout, '');
    }
    assert.match(h5box(['--rootfs', 'none.h5img']).stderr, /^h5box: cannot read none\.h5img: ENOENT/);
  });

  it('is 128 + a signal that h5box gets, after the command has it', async () => {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
      const r = await signalled(['sh', '-c', 'echo ready; sleep 30'], signal);
      assert.deepEqual([r.code, r.stdout], [code, 'ready\n'], signal);
    }
  });

  it('is 2 on a Node.js before 22, which it says it needs', () => {
    const script = `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.9.0' } });
      await import(${JSON.stringify(pathToFileURL(CLI).href)});`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^h5box: needs Node\.js 22 or later/);
  });
});

describe('h5box: options', () => {
  it('--version, --help', () => {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));
    assert.deepEqual([h5box(['--version']).stdout, h5box(['--version']).status], [`h5box ${version}\n`, 0]);
    const help = h5box(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--mount/);
  });

  it('--cwd, --env (a value, or the host\'s), and -- before a command of options', () => {
    const r = h5box(['-w', '/tmp', '-e', 'FOO=bar', '--env', 'FROM_HOST', '-e', 'UNSET_ON_HOST', '--', 'sh', '-c', 'pwd; echo $FOO $FROM_HOST; env'], {
      env: { ...process.env, FROM_HOST: 'host value' },
    });
    assert.equal(r.status, 0, r.stderr);
    const [pwd, values, ...env] = r.stdout.trimEnd().split('\n');
    assert.deepEqual([pwd, values], ['/tmp', 'bar host value']);
    // The command line's environment alone (no TERM without a terminal).
    assert.deepEqual(env.map((v) => v.split('=')[0]).sort(), ['FOO', 'FROM_HOST', 'HOME', 'PATH', 'USER']);
  });

  it('--mount: a host directory, read and written in place; :ro, read only', () => {
    const dir = join(tmp, 'shared');
    mkdirSync(dir);
    writeFileSync(join(dir, 'in'), 'from the host\n');
    let r = h5box(['--mount', `${dir}:/work`, 'sh', '-c', 'cat /work/in; echo from the box > /work/out']);
    assert.deepEqual([r.status, r.stdout], [0, 'from the host\n'], r.stderr);
    assert.equal(readFileSync(join(dir, 'out'), 'utf8'), 'from the box\n');
    r = h5box(['--mount', `${dir}:/work:ro`, 'sh', '-c', 'cat /work/in; echo again > /work/out']);
    assert.deepEqual([r.status, r.stdout], [1, 'from the host\n']);
    assert.equal(readFileSync(join(dir, 'out'), 'utf8'), 'from the box\n');
  });

  it('--volume: the box\'s files kept in a host directory, from one run to the next', () => {
    const dir = join(tmp, 'volume');
    assert.equal(h5box(['--volume', `${dir}:/data`, 'sh', '-c', 'echo kept > /data/f']).status, 0);
    assert.ok(readdirSync(dir).includes('manifest'));
    assert.equal(h5box(['--volume', `${dir}:/data`, 'cat', '/data/f']).stdout, 'kept\n');
  });
});

const hasScript = spawnSync('script', ['--version']).status === 0;

describe('h5box with a terminal (script(1)\'s)', { skip: !hasScript && 'no script(1) here' }, () => {
  // The terminal's settings before, while the command runs (once it has written ./ready) and after h5box: its status.
  const SH = `
    stty -g > before
    "$NODE" "$CLI" --mount "$PWD:/m" sh -c "echo ready; touch /m/ready; sleep $SLEEP; exit 5" < /dev/tty &
    p=$!
    i=0
    while [ ! -e ready ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
    stty -g > during
    [ "$HOW" = exit ] || kill -"$HOW" $p
    wait $p
    echo $? > status
    stty -g > after
  `;
  const terminal = (how: string) => {
    const dir = mkdtempSync(join(tmp, 'tty-'));
    writeFileSync(join(dir, 'run.sh'), SH);
    const env = { ...process.env, NODE: process.execPath, CLI, HOW: how, SLEEP: how === 'exit' ? '1' : '30' };
    const r = spawnSync('script', ['-qec', 'sh run.sh', '/dev/null'], { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const read = (f: string) => readFileSync(join(dir, f), 'utf8').trim();
    return { before: read('before'), during: read('during'), after: read('after'), status: Number(read('status')), out: r.stdout };
  };

  for (const [how, status, end] of [['exit', 5, 'the command ends'], ['TERM', 143, 'SIGTERM to h5box'], ['HUP', 129, 'SIGHUP to h5box']] as const) {
    it(`raw while the command runs, as it was after: ${end}`, () => {
      const t = terminal(how);
      assert.notEqual(t.during, t.before, 'raw while the command runs');
      assert.equal(t.after, t.before, 'as it was');
      assert.equal(t.status, status);
      assert.match(t.out, /ready\r*\n/);
    });
  }
});
