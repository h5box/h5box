// GNU Bash, built with the real C toolchain (tools/toolchain/build-bash.sh)
// and installed from demo/apps/bash.wasm, which is not committed: without it
// the suite skips itself. See docs/toolchain.md for how to build it.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasApp, type Session, type TestKernel } from './helpers.ts';

const BASH = '/usr/bin/bash';

describe('bash', { skip: !hasApp('bash') && 'demo/apps/bash.wasm is not there' }, () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  /** Runs a script with `bash -c`. */
  const bash = (script: string, opts: { stdin?: string; args?: string[] } = {}) =>
    t.exec([BASH, '-c', script, 'bash', ...(opts.args ?? [])], { stdin: opts.stdin, cwd: '/root' });

  /** Runs a script and expects it to succeed with exactly this output. */
  const expect = async (script: string, stdout: string, opts: { stdin?: string } = {}) => {
    const r = await bash(script, opts);
    assert.equal(r.stderr, '', `stderr of: ${script}`);
    assert.equal(r.stdout, stdout, `stdout of: ${script}`);
    assert.equal(r.code, 0, `exit status of: ${script}`);
  };

  describe('scripts', () => {
    it('runs -c with pipelines and redirections', async () => {
      await expect(
        [
          'echo "${BASH_VERSION:0:4}"',
          'seq 1 10 | grep 1 | sort -r | head -n 2',
          'echo one > /tmp/f; echo two >> /tmp/f; cat < /tmp/f',
          'ls /nonexistent 2>/dev/null || echo "status $?"',
          '{ echo out; echo err >&2; } 2>&1 >/dev/null | grep -c err',
          'echo both &> /tmp/both; cat /tmp/both',
        ].join('\n'),
        '5.3.\n10\n1\none\ntwo\nstatus 1\n1\nboth\n',
      );
    });

    it('expands here-documents and here-strings', async () => {
      await expect(
        ['x=world', 'cat <<EOF', 'hello $x $((1 + 2))', 'EOF', 'cat <<-"EOF"', '\tliteral $x', '\tEOF', 'read a b <<< "1 2"; echo "$b$a"', 'cat <<< "$x"', 'n=$(cat <<EOF | wc -l', '$(seq 1 5000)', 'EOF', ')', 'echo $((n))'].join('\n'),
        'hello world 3\nliteral $x\n21\nworld\n5000\n',
      );
    });

    it('substitutes commands and processes', async () => {
      await expect(
        [
          'echo "$(echo a; echo b)" `echo c` $(echo $(echo nested))',
          'cat <(echo from-procsub)',
          'while read -r l; do echo "got $l"; done < <(seq 1 2)',
          'echo to-output > >(cat > /tmp/ps); wait $!; cat /tmp/ps',
          'diff_count=$(cat <(seq 3) <(seq 3) | wc -l); echo $diff_count',
        ].join('\n'),
        'a\nb c nested\nfrom-procsub\ngot 1\ngot 2\nto-output\n6\n',
      );
    });

    it('opens its standard streams again by /dev/std*, /dev/fd/N and process substitution (pipes, files)', async () => {
      // An open through a descriptor's /proc link gets no more than it asks for (docs/userland.md): what scripts do still works.
      await expect(
        [
          'cat /dev/stdin',
          'echo out > /dev/stdout; { echo err > /dev/stderr; } 2>&1',
          'echo tee | tee /dev/stderr 2>/dev/null',
          'echo piped | cat /dev/stdin | cat /dev/fd/0',
          'echo filed > /tmp/sin; cat /dev/stdin < /tmp/sin',
          '{ echo a > /dev/stdout; echo b > /dev/fd/1; } > /tmp/sout; cat /tmp/sout',
          'exec 3<>/tmp/rw; echo rw >&3; cat /dev/fd/3; exec 3>&-',
          'echo sub > >(cat > /tmp/ps2); wait $!; cat /tmp/ps2 <(echo sub-in)',
        ].join('\n'),
        'stdin text\nout\nerr\ntee\npiped\nfiled\nb\nrw\nsub\nsub-in\n',
        { stdin: 'stdin text\n' },
      );
    });

    it('has indexed and associative arrays', async () => {
      await expect(
        [
          'a=(x y z); a+=(w); echo "${a[@]}" ${#a[@]} ${a[2]} ${!a[@]} "${a[@]:1:2}" ${a[-1]}',
          'unset "a[1]"; echo "${a[@]}" ${#a[@]}',
          'declare -A m=([k]=v [j]=u); m[i]=t; m[k]+=2',
          'for k in $(printf "%s\\n" "${!m[@]}" | sort); do echo "$k=${m[$k]}"; done',
          'echo ${#m[@]} ${m[nope]:-none}; [[ -v m[j] ]] && echo has-j',
        ].join('\n'),
        'x y z w 4 z 0 1 2 3 y z w\nx z w 3\ni=t\nj=u\nk=v2\n3 none\nhas-j\n',
      );
    });

    it('evaluates [[ ]], arithmetic and brace expansion', async () => {
      await expect(
        [
          '[[ abc == a* && abc != b* ]] && echo glob',
          '[[ abc =~ ^a(b)c$ ]] && echo "${BASH_REMATCH[1]}"',
          '[[ -d /tmp && ! -e /nope && 10 -gt 9 && b > a ]] && echo tests',
          'echo $((2 ** 10)) $(( (3 + 4) * 2 )) $((7 / 2)) $((7 % 3)) $((-7 >> 1)) $((0x10 | 1)) $((5 > 3 ? 1 : 0))',
          '((i = 5, i++)); echo $i; let "j = i * 2"; echo $j; ((j > 100)) || echo small',
          'echo {a,b}{1,2} {1..9..3} {c..a} x{,y}z',
          'x=hello; echo ${x^^} ${x:1:3} ${x/l/L} ${x//l/L} ${#x} ${x#h} ${x%lo} ${y:-default}',
        ].join('\n'),
        'glob\nb\ntests\n1024 14 3 1 -4 17 1\n6\n12\nsmall\na1 a2 b1 b2 1 4 7 c b a xz xyz\nHELLO ell heLlo heLLo 5 ello hel default\n',
      );
    });

    it('calls functions, runs subshells and sources files', async () => {
      await expect(
        [
          'f() { local v=$1; echo "f:$v:$#:$FUNCNAME"; return 3; }',
          'f a b; echo "rc=$?"',
          'fact() { (( $1 <= 1 )) && echo 1 || echo $(( $1 * $(fact $(( $1 - 1 ))) )); }; fact 6',
          'x=1; (x=2; echo "in=$x"); echo "out=$x"; (exit 4); echo "rc=$?"',
          'echo \'sourced=$1; echo "in source: $#"\' > /tmp/lib.sh',
          'source /tmp/lib.sh one two; echo "$sourced"; . /tmp/lib.sh; echo "${sourced:-empty}"',
        ].join('\n'),
        'f:a:2:f\nrc=3\n720\nin=2\nout=1\nrc=4\nin source: 2\none\nin source: 0\nempty\n',
      );
    });

    it('runs EXIT, INT and ERR traps', async () => {
      await expect(
        [
          'trap \'echo "exit trap"\' EXIT',
          'trap \'echo "err trap $LINENO"\' ERR',
          'false',
          'trap \'echo "int trap"\' INT',
          'kill -INT $$',
          '(trap "echo subshell exit" EXIT; echo in-subshell)',
          'echo end',
        ].join('\n'),
        'err trap 3\nint trap\nin-subshell\nsubshell exit\nend\nexit trap\n',
      );
    });

    it('stops on errors with set -euo pipefail and exits from nested evaluations', async () => {
      let r = await bash('set -euo pipefail; echo start; false | true; echo not-reached');
      assert.deepEqual([r.code, r.stdout], [1, 'start\n']);
      r = await bash('set -u; echo "$undefined_variable"; echo not-reached');
      assert.equal(r.code, 127);
      assert.match(r.stderr, /undefined_variable: unbound variable/);
      r = await bash('set -e; f() { false; echo no; }; f; echo no');
      assert.deepEqual([r.code, r.stdout], [1, '']);
      // exit unwinds through eval and command substitution (the shell saves
      // and restores its top-level jmp_buf around each).
      r = await bash('x=$(exit 5; echo no); echo "x=[$x] $?"; eval "eval \'exit 7\'"; echo no');
      assert.deepEqual([r.code, r.stdout], [7, 'x=[] 5\n']);
    });

    it('reads input and formats output', async () => {
      await expect(
        [
          'read -r first rest; echo "[$first|$rest]"',
          'IFS=: read -ra parts; echo "${#parts[@]} ${parts[2]}"',
          'while IFS= read -r line; do echo "<$line>"; done',
          'printf "%5s|%-3d|%x|%o|%.2f|%e|%q\\n" ab 7 255 8 3.14159 12345.678 "a b"',
          'printf "(%s)" multi word; echo',
          'printf -v v "%03d" 5; echo "$v"; printf "%b" "tab\\there\\n"',
        ].join('\n'),
        '[a|b  c]\n3 z\n<  indented>\n<last>\n   ab|7  |ff|10|3.14|1.234568e+04|a\\ b\n(multi)(word)\n005\ntab\there\n',
        { stdin: 'a b  c\nx:y:z\n  indented\nlast\n' },
      );
    });

    it('has time, ulimit, wait, exec and $RANDOM', async () => {
      // bash times on the wall clock, and the box's follows the host's when that is set (WSL steps
      // it by a second or two now and then): `real` moves by as much as the box's clock was set.
      const ahead = () => t.kernel.clock.now() - performance.now();
      const before = ahead();
      const r = await bash(
        [
          'TIMEFORMAT="real=%R user=%U"; time sleep 0.2',
          'ulimit -n; ulimit -S -n 64; ulimit -n; ulimit -c',
          'sleep 0.2 & sleep 0.1 & wait; echo waited',
          '(exit 5) & wait $!; echo "rc=$?"',
          'exec 3>/tmp/e; echo to-fd-3 >&3; exec 3>&-; cat /tmp/e',
          'r=$RANDOM; [[ $r =~ ^[0-9]+$ && $r -lt 32768 ]] && echo random',
          'RANDOM=42; a=$RANDOM$RANDOM; RANDOM=42; b=$RANDOM$RANDOM; [[ $a == "$b" ]] && echo seeded',
          'exec echo replaced',
          'echo not-reached',
        ].join('\n'),
      );
      const stepped = (ahead() - before) / 1000;
      assert.equal(r.code, 0, r.stderr);
      const time = /^real=(-?\d+\.\d\d\d) user=(\d+\.\d+)\n$/.exec(r.stderr);
      assert.ok(time, r.stderr);
      const real = Number(time[1]);
      const said = `${r.stderr.trim()}, the box's clock was set ${stepped.toFixed(3)} s on`;
      assert.ok(real >= 0.2 + Math.min(0, stepped) - 0.01 && real < 1 + Math.max(0, stepped), said);
      // User time is approximated by the shell's own age; getrusage() used to
      // report it for RUSAGE_CHILDREN as well, which doubled it.
      assert.ok(Number(time[2]) <= real - Math.min(0, stepped) + 0.05, said);
      assert.equal(r.stdout, '1024\n64\n0\nwaited\nrc=5\nto-fd-3\nrandom\nseeded\nreplaced\n');
    });

    it('globs, with extglob and globstar', async () => {
      await expect(
        [
          'mkdir -p /tmp/g/d/e; cd /tmp/g; touch a.txt b.txt c.log d/e/f.txt',
          'echo *.txt [ab].* ?.log none*',
          'shopt -s extglob globstar',
          'echo !(*.log|d) @(a|c).* +([a-c]).txt',
          'echo **/*.txt',
          'shopt -s nullglob; echo none* end',
        ].join('\n'),
        'a.txt b.txt a.txt b.txt c.log none*\na.txt b.txt a.txt c.log a.txt b.txt\na.txt b.txt d/e/f.txt\nend\n',
      );
    });

    it('runs a script through #!/usr/bin/bash', async () => {
      await expect(
        [
          'printf "%s\\n" "#!/usr/bin/bash" "echo \\"\\$0 \\$1 \\${BASH_VERSINFO[0]}\\"" "exit 3" > /tmp/script.sh',
          'chmod +x /tmp/script.sh; /tmp/script.sh arg; echo "rc=$?"',
        ].join('\n'),
        '/tmp/script.sh arg 5\nrc=3\n',
      );
    });

    it('reads /etc/profile for login shells and ~/.bashrc for interactive ones', async () => {
      await expect(
        [
          'echo "export FROM_PROFILE=profile" > /etc/profile',
          'echo "FROM_RC=bashrc" > /root/.bashrc',
          'bash -l -c "echo login:\\$FROM_PROFILE:\\$FROM_RC"',
          'bash -i -c "echo interactive:\\$FROM_PROFILE:\\$FROM_RC" 2>/dev/null',
          'bash -c "echo plain:\\$FROM_PROFILE:\\$FROM_RC"',
          'rm /etc/profile /root/.bashrc',
        ].join('\n'),
        'login:profile:\ninteractive::bashrc\nplain::\n',
      );
    });
  });

  it('opens the terminal again by /dev/stdin, /dev/stdout, /dev/stderr', async () => {
    const s = await t.session([BASH, '-c', 'read -r l < /dev/stdin; echo "got $l"; echo o > /dev/stdout; echo e > /dev/stderr; echo t | tee /dev/stderr >/dev/null'], { cwd: '/root' });
    s.send('typed\r');
    await s.waitFor(/^typed\r\ngot typed\r\no\r\ne\r\nt\r\n$/);
    assert.equal(await s.exit, 0);
  });

  describe('on a terminal', () => {
    const PROMPT = /root@h5box:~# $/;
    let s: Session;

    /** Waits for the prompt at the end of the output. */
    const prompt = async () => {
      const deadline = performance.now() + 10000;
      while (!PROMPT.test(s.output)) {
        if (performance.now() > deadline) throw new Error(`no prompt; terminal output:\n${s.output}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    /** Types a command line and waits for its output and the next prompt. */
    const run = async (keys: string, output: RegExp) => {
      s.send(keys);
      await s.waitFor(output);
      await prompt();
    };

    before(async () => {
      await bash("cat > /root/.bashrc <<'EOF'\nPS1='\\u@\\h:\\w\\$ '\nEOF\nmkdir -p /tmp/cmpl; touch /tmp/cmpl/unique-name.txt");
      s = await t.session([BASH, '-i'], { cwd: '/root' });
      await s.waitFor(PROMPT, 20000);
    });
    after(async () => {
      s.send('exit\r');
      assert.equal(await s.exit, 0);
      await bash('rm /root/.bashrc');
    });

    it('shows the prompt from ~/.bashrc and runs commands', async () => {
      await run('echo hi there\r', /\r\nhi there\r\n/);
      s.send('cd /tmp\r');
      await s.waitFor(/cd \/tmp\r\nroot@h5box:\/tmp# $/);
      await run('cd\r', /\r\n/);
    });

    it('edits the line with readline: arrows, ^A, ^E, ^K', async () => {
      // "cho X", ^A, "e", ^E, "Y": echo XY
      await run('cho X\x01e\x05Y\r', /\r\nXY\r\n/);
      // Seven times left, then ^K drops " dropped".
      await run(`echo kept dropped${'\x1b[D'.repeat(8)}\x0b\r`, /\r\nkept\r\n/);
      // Left twice, insert, right, ^E, append.
      await run('echo ac\x1b[D\x1b[Db\x1b[C\x05d\r', /\r\nbacd\r\n/);
    });

    it('recalls history with up, down and ^R', async () => {
      await run('echo first-command\r', /\r\nfirst-command\r\n/);
      await run('echo second-command\r', /\r\nsecond-command\r\n/);
      await run('\x1b[A\x1b[A\x1b[A\x1b[B\r', /\r\nfirst-command\r\n/);
      // Readline redraws the search prompt one typed character at a time.
      s.send('\x12second');
      await s.waitFor(/\(reverse-i-search\)`': .*d': echo second-command/s);
      await run('\r', /\r\nsecond-command\r\n/);
      await run('history | tail -n 1\r', /\d+\s+history \| tail -n 1\r\n/);
    });

    it('completes command and file names with tab', async () => {
      s.send('whoa\t');
      await s.waitFor(/whoami $/);
      await run('\r', /\r\nroot\r\n/);
      s.send('cat /tmp/cmpl/uni\t');
      await s.waitFor(/unique-name\.txt $/);
      await run('\r', /\r\n/);
      // Two candidates: the second tab lists them.
      await bash('touch /tmp/cmpl/unique-other.txt');
      s.send('ls /tmp/cmpl/unique-\t\t');
      await s.waitFor(/unique-name\.txt\s+unique-other\.txt/);
      s.send('\x15\r');
      await prompt();
    });

    it('controls jobs: &, jobs, fg, ^Z, bg, kill %1', async () => {
      await run('sleep 100 &\r', /\[1\] \d+\r\n/);
      await run('jobs\r', /\[1\]\+\s+Running\s+sleep 100 &\r\n/);
      s.send('fg\r');
      await s.waitFor(/fg\r\nsleep 100\r\n/);
      await new Promise((r) => setTimeout(r, 300));
      s.send('\x1a');
      await s.waitFor(/\[1\]\+\s+Stopped\s+sleep 100\r\n/);
      await prompt();
      await run('bg\r', /\[1\]\+ sleep 100 &\r\n/);
      await run('jobs -l\r', /\[1\]\+\s+\d+ Running\s+sleep 100 &\r\n/);
      await run('kill %1\r', /\[1\]\+\s+Terminated\s+sleep 100\r\n/);
      await run('jobs; echo no-jobs\r', /jobs; echo no-jobs\r\nno-jobs\r\n/);
    });

    it('interrupts the foreground command with ^C, and runs an INT trap', async () => {
      s.send('sleep 100\r');
      await s.waitFor(/sleep 100\r\n/);
      await new Promise((r) => setTimeout(r, 300));
      s.send('\x03');
      await s.waitFor(/\^C/);
      await prompt();
      await run('echo status=$?\r', /status=130\r\n/);
      // ^C on a half-typed line discards it.
      // Sent in two parts: ^C flushes input that readline has not read yet.
      // The pause lets readline go back to waiting for a key: a SIGINT that
      // arrives while it is still redrawing is only acted on after the next
      // key (readline's own behaviour, more likely here as syscalls are slower).
      s.send('echo discarded');
      await s.waitFor(/echo discarded$/);
      await new Promise((r) => setTimeout(r, 200));
      s.send('\x03');
      await s.waitFor(/^\^C\r\n/);
      await prompt();
      await run('echo after\r', /\r\nafter\r\n/);
      assert.ok(!s.output.includes('\r\ndiscarded\r\n'), 'the discarded line must not run');
      await run('trap "echo trapped" INT; kill -INT $$; trap - INT\r', /\r\ntrapped\r\n/);
    });

    it('follows window resizes', async () => {
      s.resize(100, 30);
      await run('echo "size=$COLUMNS,$LINES"\r', /size=100,30\r\n/);
      s.resize(72, 20);
      await run('echo "size=$COLUMNS,$LINES"\r', /size=72,20\r\n/);
    });
  });
});
