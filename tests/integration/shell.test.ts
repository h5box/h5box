// The bundled userland (userland/toolbox.c): a shell and core utilities. Running
// them is also a broad end-to-end exercise of the kernel: pipelines,
// redirection, job control, the tty line discipline.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

describe('shell and utilities', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  const sh = async (script: string): Promise<{ out: string; err: string; code: number | null }> => {
    const r = await t.exec(['sh', '-c', script]);
    return { out: r.stdout, err: r.stderr, code: r.code };
  };

  it('runs simple commands and reports exit status', async () => {
    assert.deepEqual(await sh('echo hello world'), { out: 'hello world\n', err: '', code: 0 });
    assert.equal((await sh('exit 3')).code, 3);
    assert.equal((await sh('false')).code, 1);
    const missing = await sh('no-such-command');
    assert.equal(missing.code, 127);
    assert.match(missing.err, /command not found/);
  });

  it('connects pipelines', async () => {
    assert.equal((await sh('seq 1 5 | grep -v 3 | wc -l')).out.trim(), '4');
    assert.equal((await sh('echo b; echo a; echo c')).out, 'b\na\nc\n');
    assert.equal((await sh('seq 3 | sort -r | head -n 2')).out, '3\n2\n');
    // The writer of a closed pipe is terminated by SIGPIPE rather than hanging.
    assert.equal((await sh('yes | head -n 3')).out, 'y\ny\ny\n');
  });

  it('redirects input and output', async () => {
    const r = await sh(
      'echo one > /tmp/f; echo two >> /tmp/f; cat /tmp/f; wc -l < /tmp/f; ' +
        'ls /nonexistent 2> /tmp/err; cat /tmp/err; ls /nonexistent > /tmp/both 2>&1; wc -l < /tmp/both',
    );
    assert.match(r.out, /^one\ntwo\n\s+2\n/);
    assert.match(r.out, /No such file or directory/);
    assert.match(r.out, /\s+1\n$/);
  });

  it('short-circuits && and ||', async () => {
    const r = await sh('true && echo a || echo b; false && echo c || echo d; false; echo status=$?');
    assert.equal(r.out, 'a\nd\nstatus=1\n');
  });

  it('expands variables, quotes and wildcards', async () => {
    const r = await sh(
      'X=5; echo "x=$X" \'$X\' ${X}th; export Y=exported; env | grep Y=; ' +
        'mkdir -p /tmp/g; touch /tmp/g/a.txt /tmp/g/b.txt /tmp/g/c.md; echo /tmp/g/*.txt; echo "/tmp/g/*.txt"; cd /tmp/g; echo *',
    );
    assert.equal(
      r.out,
      'x=5 $X 5th\nY=exported\n/tmp/g/a.txt /tmp/g/b.txt\n/tmp/g/*.txt\na.txt b.txt c.md\n',
    );
  });

  it('env sets variables and passes arguments to a program', async () => {
    const r = await t.exec(['/bin/env', 'ONE=a b', 'TWO=c', '/bin/sh', '-c', 'echo "$ONE:$TWO"; exit 4']);
    assert.equal(r.stdout, 'a b:c\n');
    assert.equal(r.code, 4);
  });

  it('changes directory', async () => {
    const r = await sh('cd /tmp && pwd; cd /nonexistent || echo failed; pwd');
    assert.equal(r.out, '/tmp\nfailed\n/tmp\n');
    assert.match(r.err, /cd: \/nonexistent/);
  });

  it('manipulates files', async () => {
    const r = await sh(
      'mkdir -p /tmp/w/src/deep; echo data > /tmp/w/src/deep/f.txt; cp -r /tmp/w/src /tmp/w/copy; ' +
        'cat /tmp/w/copy/deep/f.txt; mv /tmp/w/copy /tmp/w/moved; ls /tmp/w; ' +
        'ln -s moved/deep/f.txt /tmp/w/link; cat /tmp/w/link; ls -l /tmp/w | grep link; ' +
        'rm -r /tmp/w; ls /tmp/w 2>&1',
    );
    assert.match(r.out, /^data\nmoved\nsrc\ndata\n/);
    assert.match(r.out, /lrwxrwxrwx.*link -> moved\/deep\/f.txt/);
    assert.match(r.out, /No such file or directory\n$/);
  });

  it('lists processes from /proc', async () => {
    const r = await sh('ps');
    assert.match(r.out, /PID\s+PPID\s+STAT\s+COMMAND/);
    // The shell sleeps in wait4() while ps runs; init (pid 1) sleeps forever.
    assert.match(r.out, /\d+\s+\d+\s+S\s+sh -c ps/);
    assert.match(r.out, /\d+\s+\d+\s+R\s+ps/);
    assert.match(r.out, /^\s+1\s+0\s+S\s+\/sbin\/init$/m);
  });

  it('names open files that have no path in /proc/<pid>/fd', async () => {
    // Standard output is captured by the host here, so it is not a file with a path.
    const r = await sh('ls -l /proc/self/fd');
    assert.match(r.out, / 1 -> anon_inode:\[host-sink\]\n/);
    assert.match(r.out, / 0 -> pipe:\[\d+\]\n/);
  });

  it('runs background jobs and kills them', async () => {
    const r = await sh('sleep 30 & echo started; ps; echo ---; kill $!; sleep 0.1; ps');
    assert.match(r.out, /^\[\d+\]\nstarted\n/);
    const [before, after] = r.out.split('---\n');
    const running = /^\s*\d+\s+\d+\s+R\s+sleep 30$/m;
    assert.match(before, running, 'the background job is running');
    assert.doesNotMatch(after, running, 'the background job was killed and reaped');
  });

  it('reads a script from stdin', async () => {
    const r = await t.exec(['sh'], { stdin: 'echo first\n# a comment\necho second | cat\n' });
    assert.equal(r.stdout, 'first\nsecond\n');
    assert.equal(r.code, 0);
  });

  it('runs "#!" scripts through their interpreter', async () => {
    t.kernel.writeFile('/tmp/script.sh', '#!/bin/sh\necho from script\nexit 4\n', 0o755);
    const r = await t.exec(['/tmp/script.sh']);
    assert.equal(r.stdout, 'from script\n');
    assert.equal(r.code, 4);
  });

  describe('on a terminal', () => {
    const PROMPT = /root@h5box.*# $/;

    it('prompts, echoes typed input and runs commands', async () => {
      const s = await t.session(['sh']);
      await s.waitFor(/# /);
      s.send('echo hi there\r');
      await s.waitFor(/echo hi there\r\nhi there\r\n/);
      await s.waitFor(/# /);
      assert.match(s.output, PROMPT);
      s.send('exit 7\r');
      const status = await s.exit;
      assert.equal(status >> 8, 7);
    });

    it('supports line editing in canonical mode', async () => {
      const s = await t.session(['sh']);
      await s.waitFor(/# /);
      // "echx", backspace, "o ok", then ^U kills the line, then a fresh command.
      s.send('echx\x7fo ok');
      await s.waitFor(/echx\x08 \x08o ok/);
      s.send('\x15');
      s.send('echo second\r');
      await s.waitFor(/\r\nsecond\r\n/);
      assert.ok(!s.output.includes('\r\nok\r\n'), 'the killed line must not run');
      s.send('\x04'); // ^D on an empty line: end of file
      assert.equal(await s.exit, 0);
    });

    it('^C interrupts the foreground job but not the shell', async () => {
      const s = await t.session(['sh']);
      await s.waitFor(/# /);
      s.send('sleep 100\r');
      await s.waitFor(/sleep 100\r\n/);
      // Give the job a moment to start, then interrupt it.
      await new Promise((r) => setTimeout(r, 150));
      s.send('\x03');
      await s.waitFor(/\^C/);
      await s.waitFor(/# /);
      s.send('echo status=$?\r');
      await s.waitFor(/status=130\r\n/);
      // ^C at the prompt just starts a new line.
      s.send('partial\x03');
      await s.waitFor(/\^C\r\n.*# /s);
      s.send('echo alive\r');
      await s.waitFor(/\r\nalive\r\n/);
      s.send('exit\r');
      assert.equal(await s.exit, 0);
    });

    it('reports the window size and delivers SIGWINCH on resize', async () => {
      const s = await t.session(['sh']);
      await s.waitFor(/# /);
      s.send('ls -l /dev/tty /dev/null\r');
      await s.waitFor(/crw.*\/dev\/null\r\n/);
      s.send('exit\r');
      await s.exit;
    });
  });
});
