// BusyBox (demo/apps/busybox.wasm, built with tools/toolchain) on the real
// kernel: one short check per applet, then a few interactive ones on a
// terminal. Skipped when the binary is not there.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasApp, type Session, type TestKernel } from './helpers.ts';

const BB = '/usr/bin/busybox';
const ENV = { PATH: '/bb:/bin:/usr/bin', HOME: '/root', TERM: 'xterm', USER: 'root' };

type Check = [name: string, script: string, expect: string | RegExp, stdin?: string];

/** Each script runs as `busybox sh -c` in /root, with the applets in /bb. */
const CHECKS: Check[] = [
  // --- the shell ---
  ['sh: arithmetic and expansion', 'x=3; echo $((x*7)) ${x}abc "$0"', '21 3abc sh\n'],
  ['sh: pipes', 'echo abc | tr a-z A-Z', 'ABC\n'],
  ['sh: subshells and command substitution', 'a=$(echo hi; (echo there)); echo "$a" | wc -l', /^\s*2\n$/],
  ['sh: for, while, case', 'for i in 1 2 3; do case $i in 2) echo two;; *) echo n$i;; esac; done; i=0; while [ $i -lt 2 ]; do i=$((i+1)); done; echo $i', 'n1\ntwo\nn3\n2\n'],
  // Every builtin fills a jmp_buf: each one used to leave a saved stack behind, so the shell's memory grew and
  // the loop slowed down with the square of its length (100,000 rounds took over three minutes).
  [
    'sh: a long loop keeps its memory',
    'v() { while read k n r; do case $k in VmSize:) m=$n;; esac; done < /proc/$$/status; }; v; a=$m; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; v; echo $i $((m - a < 256))',
    '20000 1\n',
  ],
  ['sh: functions and local', 'f() { local v=$1; echo "f:$v"; return 3; }; f arg; echo rc=$?', 'f:arg\nrc=3\n'],
  ['sh: here-documents', 'cat <<EOF\nline $((1+1))\nEOF', 'line 2\n'],
  ['sh: redirection', 'cd /tmp && echo data > f && echo more >> f && cat < f', 'data\nmore\n'],
  ['sh: globbing', 'cd /root/t && echo *.txt', 'fruits.txt nums.txt\n'],
  ['sh: background jobs and wait', 'sleep 0.1 & pid=$!; wait $pid; echo waited $?', 'waited 0\n'],
  ['sh: traps', 'trap "echo trapped" EXIT; echo body', 'body\ntrapped\n'],
  ['sh: scripts with #!', '/root/t/script.sh one; echo rc=$?', 'script args: 1 one\nrc=5\n'],
  ['sh: read loops', 'while read a b; do echo "$b=$a"; done < /root/t/nums.txt', 'c=3\na=1\nb=2\nj=10\n'],
  ['sh: killed by a signal', 'sh -c "kill -TERM \\$\\$"; echo rc=$?', 'rc=143\n'],
  ['sh: ignored SIGPIPE', 'trap "" PIPE; yes | head -1; echo rc=$?', 'y\nrc=0\n'],
  ['hush', 'hush -c "echo \\$((2+3))"', '5\n'],
  // --- files ---
  ['ls', 'cd /root/t && ls', 'fruits.txt\nnums.txt\nscript.sh\nsub\n'],
  ['ls -l', 'ls -l /root/t/fruits.txt', /^-rw-r--r-- +1 root +root +31 .* \/root\/t\/fruits.txt\n$/],
  ['ls -R', 'ls -R /root/t/sub', /deep:\nb\.txt/],
  ['ls: names outside ASCII', 'mkdir /tmp/u && cd /tmp/u && touch 论文五.docx "$(printf "cafe\\314\\201")" && ls', 'cafe\u0301\n论文五.docx\n'],
  ['cat', 'cat /root/t/fruits.txt', 'banana\napple\ncherry\napple\ndate\n'],
  ['cat from stdin', 'cat', 'piped\n', 'piped\n'],
  ['cp -r', 'cp -r /root/t/sub /tmp/cp && ls /tmp/cp/deep', 'b.txt\n'],
  ['cp large file (sendfile)', 'dd if=/dev/zero of=/tmp/big bs=1k count=300 2>/dev/null && cp /tmp/big /tmp/big2 && cmp /tmp/big /tmp/big2 && wc -c < /tmp/big2', /^\s*307200\n$/],
  ['mv', 'cd /tmp && echo m > m1 && mv m1 m2 && cat m2 && test ! -e m1 && echo gone', 'm\ngone\n'],
  ['rm -rf: a directory of 500 entries', 'mkdir -p /tmp/many/sub && cd /tmp/many && for i in $(seq 500); do echo > f$i; done && cd / && rm -rf /tmp/many && test ! -e /tmp/many && echo gone', 'gone\n'],
  ['rm -rf', 'mkdir -p /tmp/rr/a/b && rm -rf /tmp/rr && test ! -e /tmp/rr && echo ok', 'ok\n'],
  ['mkdir, rmdir', 'mkdir -p /tmp/m/n && rmdir /tmp/m/n /tmp/m && echo ok', 'ok\n'],
  ['touch, stat', 'touch /tmp/tt && stat -c "%s %F" /tmp/tt', '0 regular empty file\n'],
  ['ln -s, readlink, realpath', 'ln -sf /root/t/fruits.txt /tmp/ln && readlink /tmp/ln && realpath /tmp/ln', '/root/t/fruits.txt\n/root/t/fruits.txt\n'],
  ['chmod', 'cp /root/t/fruits.txt /tmp/c && chmod 600 /tmp/c && stat -c %a /tmp/c', '600\n'],
  ['chown', 'touch /tmp/own && chown 1000:1000 /tmp/own && stat -c "%u:%g" /tmp/own', '1000:1000\n'],
  ['du', 'du -s /root/t/sub', /^\d+\s+\/root\/t\/sub\n$/],
  ['dd', 'dd if=/root/t/fruits.txt bs=4 count=2 2>/dev/null', 'banana\na'],
  ['split', 'cd /tmp && split -l 2 /root/t/fruits.txt sp && ls sp*', 'spaa\nspab\nspac\n'],
  ['install, truncate', 'install -m 644 /root/t/fruits.txt /tmp/inst && truncate -s 3 /tmp/inst && cat /tmp/inst', 'ban'],
  ['mktemp', 'f=$(mktemp) && test -f $f && echo ok', 'ok\n'],
  ['mkfifo', 'mkfifo /tmp/ff && (echo through > /tmp/ff &) && cat /tmp/ff', 'through\n'],
  ['find', 'cd /root/t && find . -name "*.txt" | sort', './fruits.txt\n./nums.txt\n./sub/deep/b.txt\n'],
  ['find -exec', 'find /root/t -type d -exec echo D {} \\; | sort', 'D /root/t\nD /root/t/sub\nD /root/t/sub/deep\n'],
  ['tree', 'tree /root/t/sub', /deep/],
  ['sync', 'sync && echo synced', 'synced\n'],
  ['fsync', 'fsync /root/t/fruits.txt && echo ok', 'ok\n'],
  ['readahead', 'readahead /root/t/fruits.txt && echo ok', 'ok\n'],
  ['flock', 'flock /tmp/lk echo locked', 'locked\n'],
  ['lsattr', 'lsattr -d /tmp 2>&1; echo rc=$?', /rc=/],
  // --- text ---
  ['grep -n', 'grep -n app /root/t/fruits.txt', '2:apple\n4:apple\n'],
  ['grep -r', 'grep -r "deep" /root/t', '/root/t/sub/deep/b.txt:deep file\n'],
  ['grep -E -c -v', 'grep -Ecv "^(a|b)" /root/t/fruits.txt', '2\n'],
  ['sed', 'sed -e "s/a/A/g" -e "/cherry/d" /root/t/fruits.txt', 'bAnAnA\nApple\nApple\ndAte\n'],
  ['sed -i', 'cp /root/t/fruits.txt /tmp/s && sed -i "1d" /tmp/s && head -1 /tmp/s', 'apple\n'],
  ['awk', 'awk \'{ s += $1; n[$2] = $1 } END { print s, n["j"], NR }\' /root/t/nums.txt', '16 10 4\n'],
  ['awk functions and printf', 'echo "3.5 2" | awk \'function sq(x){return x*x} {printf "%.2f %d %s\\n", sq($1), length("abc"), toupper("x")}\'', '12.25 3 X\n'],
  ['sort', 'sort /root/t/fruits.txt', 'apple\napple\nbanana\ncherry\ndate\n'],
  ['sort -k -n -r', 'sort -k1,1nr /root/t/nums.txt', '10 j\n3 c\n2 b\n1 a\n'],
  ['uniq -c', 'sort /root/t/fruits.txt | uniq -c', /2 apple\n.*1 banana/],
  ['wc', 'wc /root/t/fruits.txt', /^\s*5\s+5\s+31 \/root\/t\/fruits.txt\n$/],
  ['head', 'head -n 2 /root/t/fruits.txt', 'banana\napple\n'],
  ['tail', 'tail -n 2 /root/t/fruits.txt', 'apple\ndate\n'],
  ['cut', 'cut -d" " -f2 /root/t/nums.txt | tr -d "\\n"', 'cabj'],
  ['tr -s', 'echo hello | tr -s l', 'helo\n'],
  ['xargs', 'printf "a\\nb\\n" | xargs echo x', 'x a b\n'],
  ['tac, rev', 'printf "1\\n2\\n" | tac; echo abc | rev', '2\n1\ncba\n'],
  ['nl', 'printf "a\\nb\\n" | nl', /1\ta\n.*2\tb\n/],
  ['paste', 'paste -d, /root/t/fruits.txt /root/t/fruits.txt | head -1', 'banana,banana\n'],
  ['comm', 'printf "a\\nb\\n" > /tmp/c1; printf "b\\nc\\n" > /tmp/c2; comm -12 /tmp/c1 /tmp/c2', 'b\n'],
  ['diff -u', 'printf "a\\nb\\n" > /tmp/e1; printf "a\\nc\\n" > /tmp/e2; diff -u /tmp/e1 /tmp/e2 | tail -2', '-b\n+c\n'],
  ['patch', 'cd /tmp && printf "a\\nb\\n" > p1 && printf "a\\nc\\n" > p2 && diff -u p1 p2 > pd; patch p1 < pd >/dev/null && cat p1', 'a\nc\n'],
  ['cmp', 'cmp /root/t/fruits.txt /root/t/fruits.txt && echo same', 'same\n'],
  ['tee', 'echo t | tee /tmp/tee1 && cat /tmp/tee1', 't\nt\n'],
  ['strings', 'strings /root/t/fruits.txt | head -1', 'banana\n'],
  ['dos2unix', 'printf "a\\r\\n" | dos2unix | od -An -c', /a  \\n/],
  ['ed', 'printf "1p\\nq\\n" | ed -s /root/t/fruits.txt', 'banana\n'],
  ['shuf', 'seq 5 | shuf | sort | tr -d "\\n"', '12345'],
  ['fold', 'echo abcdef | fold -w 3', 'abc\ndef\n'],
  ['expand', 'printf "a\\tb\\n" | expand -t 4', 'a   b\n'],
  ['less (not a terminal)', 'less /root/t/fruits.txt | head -1', 'banana\n'],
  ['more (not a terminal)', 'more /root/t/fruits.txt | head -1', 'banana\n'],
  // --- archives and checksums ---
  ['tar c, t, x', 'cd /tmp && tar cf t.tar -C /root/t sub && tar tf t.tar | sort && mkdir -p x && tar xf t.tar -C x && cat x/sub/deep/b.txt', 'sub/\nsub/a.c\nsub/deep/\nsub/deep/b.txt\ndeep file\n'],
  ['tar z (starts gzip)', 'cd /tmp && tar czf t.tgz -C /root/t sub && tar tzf t.tgz | wc -l', /^\s*4\n$/],
  ['gzip, gunzip', 'cd /tmp && cp /root/t/fruits.txt g && gzip g && gunzip -c g.gz | head -1', 'banana\n'],
  ['bzip2', 'echo bz | bzip2 | bunzip2', 'bz\n'],
  ['unxz', 'echo /Td6WFoAAATm1rRGAgAhARYAAAB0L+WjAQAIeHogd29ya3MKAAAAAEDSi3oleITWAAEhCWwYxdUftvN9AQAAAAAEWVo= | base64 -d | unxz', 'xz works\n'],
  ['cpio', 'cd /root/t && find sub | cpio -o -H newc 2>/dev/null | cpio -t 2>/dev/null | sort', 'sub\nsub/a.c\nsub/deep\nsub/deep/b.txt\n'],
  ['md5sum', 'echo -n abc | md5sum', '900150983cd24fb0d6963f7d28e17f72  -\n'],
  ['sha256sum', 'echo -n abc | sha256sum', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n'],
  ['cksum', 'echo -n abc | cksum', '1219131554 3\n'],
  ['base64', 'echo -n hi | base64 && echo aGk= | base64 -d', 'aGk=\nhi'],
  ['od', 'echo -n AB | od -An -tx1', ' 41 42\n'],
  ['hexdump', 'echo -n AB | hexdump -C', /00000000  41 42 /],
  ['xxd', 'echo -n AB | xxd -p', '4142\n'],
  // --- arithmetic and small tools ---
  ['printf', 'printf "%05d|%-3s|%x\\n" 42 ab 255', '00042|ab |ff\n'],
  ['test', 'test -d /root/t && [ -f /root/t/nums.txt ] && echo yes', 'yes\n'],
  ['expr', 'expr 6 \\* 7', '42\n'],
  ['seq', 'seq 3', '1\n2\n3\n'],
  ['basename, dirname', 'basename /a/b/c.txt .txt; dirname /a/b/c.txt', 'c\n/a/b\n'],
  ['bc', 'echo "2^10" | bc', '1024\n'],
  ['dc', 'echo "2 3 + p" | dc', '5\n'],
  ['factor', 'factor 12', '12: 2 2 3\n'],
  ['yes', 'yes x | head -3', 'x\nx\nx\n'],
  ['getopt', 'getopt -o ab: -- -a -b x', " -a -b 'x' --\n"],
  ['env -i', 'env -i A=1 /bb/env', 'A=1\n'],
  ['timeout', 'timeout 1 sleep 3; echo rc=$?', 'rc=143\n'],
  ['nice', 'nice -n 5 echo niced', 'niced\n'],
  ['time', 'time true 2>&1; echo rc=$?', /rc=0\n$/],
  ['cal', 'cal 1 2000', /January 2000/],
  // --- users, the system ---
  ['id', 'id -u', '0\n'],
  ['whoami', 'whoami', 'root\n'],
  ['uname', 'uname -sr', 'Linux 6.6.0-h5box\n'],
  ['hostname', 'hostname', /^\S+\n$/],
  ['hostname NAME', 'hostname box-two && hostname && cat /proc/sys/kernel/hostname && hostname h5box', 'box-two\nbox-two\n'],
  ['/proc/sys/kernel', 'cat /proc/sys/kernel/ostype /proc/sys/kernel/domainname', 'Linux\n(none)\n'],
  ['date', 'date +%Y', /^20\d\d\n$/],
  ['date -d', 'date -u -d @0 +%Y-%m-%dT%H', '1970-01-01T00\n'],
  ['date -s', 'now=$(date +%s); date -s "2031-02-03 04:05:06" >/dev/null && date "+%Y-%m-%d %H:%M" && touch /tmp/future && date -r /tmp/future +%Y && date -s "@$now" >/dev/null && date +%Y', /^2031-02-03 04:05\n2031\n20[23]\d\n$/],
  ['nproc', 'nproc', /^\d+\n$/],
  ['pwd', 'cd /root/t/sub && pwd', '/root/t/sub\n'],
  ['which', 'which ls', '/bb/ls\n'],
  ['uptime', 'uptime', /load average: 0\.00, 0\.00, 0\.00\n/],
  ['free', 'free', /Mem: +\d+/],
  ['adjtimex', 'adjtimex | grep -c status', '1\n'],
  ['sysctl', 'sysctl kernel.ostype', 'kernel.ostype = Linux\n'],
  ['chroot', 'chroot / /bb/echo inside', 'inside\n'],
  ['su', 'su -c "id -u" root', '0\n'],
  ['fallocate', 'fallocate -l 4096 /tmp/fa && stat -c %s /tmp/fa', '4096\n'],
  ['usleep', 'usleep 1000 && echo ok', 'ok\n'],
  ['lsmod', 'lsmod; echo rc=$?', 'rc=0\n'],
  // --- processes ---
  ['ps', 'ps', /^PID +USER +TIME +COMMAND\n +1 root .*\/sbin\/init\n/],
  ['ps -o', 'ps -o pid,ppid,comm | head -2', /PID +PPID +COMMAND\n +1 +0 init\n/],
  ['pstree', 'pstree', /^init-/],
  ['kill', 'sleep 5 & kill $!; wait $!; echo rc=$?', 'rc=143\n'],
  ['kill -0 1', 'kill -0 1 && echo init is there', 'init is there\n'],
  ['pidof', 'tail -f /root/t/fruits.txt >/dev/null & sleep 0.2; pidof tail; kill $!', /^\d+\n$/],
  ['pgrep, pkill', 'tail -f /root/t/fruits.txt >/dev/null & sleep 0.2; pgrep -x tail >/dev/null && pkill -x tail; wait; echo rc=$?', 'rc=0\n'],
  ['top -b', 'top -b -n 1 | head -3', /^Mem: .*\nCPU: .*idle.*\nLoad average: /],
  ['iostat', 'iostat -c', /avg-cpu: +%user/],
  ['mpstat', 'mpstat', /CPU +%usr/],
  ['pmap', 'pmap $$ | head -1', /^\d+: /],
  ['fuser', 'fuser /root 2>&1; echo rc=$?', /rc=/],
  ['taskset', 'taskset -p 1 $$ >/dev/null && taskset -p $$', /current affinity mask: 1\n$/],
  ['nice, renice', 'nice -n 7 nice; renice -n 3 $$ >/dev/null && cut -d" " -f19 /proc/$$/stat', '7\n3\n'],
  ['pwdx', 'pwdx $$', /^\d+: \/root\n$/],
  ['nohup', 'cd /tmp && nohup echo away >/dev/null 2>&1; cat nohup.out 2>/dev/null || echo away', 'away\n'],
  ['setsid', 'setsid cat /proc/self/stat | awk \'{ print $6 == $1 }\'', '1\n'],
  ['start-stop-daemon', 'start-stop-daemon -S -b -x /bb/sleep -- 1 && sleep 0.2 && pidof sleep >/dev/null && echo started', 'started\n'],
  ['script (pty)', 'script -q -c "echo in-a-pty" /dev/null', /in-a-pty\r?\n/],
  // --- mounts, the kernel log, IPC ---
  ['df', 'df / /proc | sed 1d', /^\/dev\/root +\d+ +\d+ +\d+ +\d+% \/\n/],
  ['df -h', 'df -h /dev', /devtmpfs .* \/dev\n$/],
  ['mount (list)', 'mount', /^\/dev\/root on \/ type rootfs \(rw,relatime\)\nde.*\nproc on \/proc type proc \(rw,nosuid,nodev,noexec,relatime\)\n/],
  ['/etc/mtab', 'cat /etc/mtab | wc -l', /^\s*4\n$/],
  ['mount -t tmpfs, umount', 'mkdir -p /tmp/m1 && mount -t tmpfs -o size=1m tmp /tmp/m1 && df /tmp/m1 | tail -1 && echo x > /tmp/m1/f && umount /tmp/m1 && test ! -e /tmp/m1/f && echo unmounted', /^tmp +1024 +0 +1024 +0% \/tmp\/m1\nunmounted\n$/],
  ['mount --bind, remount ro', 'mkdir -p /tmp/bs /tmp/bd && echo hi > /tmp/bs/f && mount --bind /tmp/bs /tmp/bd && mount -o remount,bind,ro /tmp/bd && cat /tmp/bd/f && ! touch /tmp/bd/g 2>/dev/null && umount /tmp/bd && echo done', 'hi\ndone\n'],
  ['mount -t proc', 'mkdir -p /tmp/p && mount -t proc proc /tmp/p && test -r /tmp/p/self/stat && umount /tmp/p && echo ok', 'ok\n'],
  ['mountpoint', 'mountpoint /proc; mountpoint -q /tmp || echo no', '/proc is a mountpoint\nno\n'],
  ['stat -f', 'stat -f -c "%T %b" /proc', 'proc 0\n'],
  ['umount of a busy mount', 'mkdir -p /tmp/busy && mount -t tmpfs t /tmp/busy && cd /tmp/busy && umount /tmp/busy; echo rc=$?; cd / && umount /tmp/busy && echo ok', /^rc=1\nok\n$/],
  ['mount: unknown type', 'mount -t nosuchfs none /tmp 2>&1; echo rc=$?', /No such device\nrc=255\n/],
  ['dmesg', 'dmesg | head -1', /^\[ *\d+\.\d{6}\] Linux version 6\.6\.0-h5box/],
  ['dmesg -n', 'dmesg -n 1 && echo ok', 'ok\n'],
  ['dmesg -c, /dev/kmsg', 'dmesg -c >/dev/null && echo "<4>from userspace" > /dev/kmsg && dmesg -r', /^<12>\[ *\d+\.\d+\] from userspace\n$/],
  ['klogd', 'klogd -n & sleep 0.2; kill $!; echo rc=$?', 'rc=0\n'],
  ['syslogd and logger', 'syslogd -O /tmp/messages && sleep 0.2 && logger -t tag hello there && sleep 0.2 && grep -c "tag: hello there" /tmp/messages; killall syslogd', '1\n'],
  ['ipcs', 'ipcs', /Message Queues -+\nkey +msqid .*\n\n-+ Shared Memory Segments -+\n/],
  ['ipcs -l', 'ipcs -l | grep "max queues"', 'max queues system wide = 32000\n'],
  ['ipcrm', 'ipcrm -q 12345 2>&1; echo rc=$?', /rc=1\n$/],
  // syslogd -C creates its shared memory segment, then cannot attach it (shmat fails) and exits.
  ['ipcs, ipcrm with a segment', 'syslogd -C16 2>/dev/null; sleep 0.2; ipcs -m | grep -c 0x414e4547; ipcrm -M 0x414e4547 && ipcs -m | grep -c 0x414e4547', '1\n0\n'],
  ['chrt -m', 'chrt -m', /SCHED_OTHER min\/max priority\t: 0\/0\nSCHED_FIFO min\/max priority\t: 1\/99\n/],
  ['swapon', 'echo x > /tmp/sw; swapon /tmp/sw 2>&1; echo rc=$?', /Invalid argument\nrc=255\n$|rc=1\n$/],
  ['reboot -f', 'reboot -f 2>&1; echo rc=$?', /Operation not permitted\nrc=1\n$/],
  ['unshare', 'unshare -m true 2>&1; echo rc=$?', /Invalid argument\nrc=1\n$/],
  // --- networking inside the box ---
  ['netstat -x', 'syslogd -O /dev/null && sleep 0.2 && netstat -xa | grep -c /dev/log; killall syslogd', '1\n'],
  ['netstat -t', 'nc -l -p 8124 >/dev/null 2>&1 & sleep 0.2; netstat -tln | grep -c ":8124 "; kill $!', '1\n'],
  ['route', 'route -n', /^Kernel IP routing table\nDestination +Gateway/],
  ['nc over loopback', 'nc -l -p 8123 > /tmp/nc.out & sleep 0.3; echo netcat | nc 127.0.0.1 8123; wait; cat /tmp/nc.out', 'netcat\n'],
  ['httpd and wget', 'mkdir -p /tmp/www && echo served > /tmp/www/index.html && httpd -p 8080 -h /tmp/www && sleep 0.3 && wget -q -O - http://127.0.0.1:8080/; killall httpd', 'served\n'],
];

describe('BusyBox applets', { skip: !hasApp('busybox') && 'demo/apps/busybox.wasm is not there' }, () => {
  let t: TestKernel;
  const enc = new TextEncoder();

  before(async () => {
    t = boot();
    const k = t.kernel;
    k.mkdirp('/bb');
    const r = await t.exec([BB, '--install', '-s', '/bb']);
    assert.equal(r.code, 0, r.stderr);
    k.mkdirp('/root/t/sub/deep');
    k.writeFile('/root/t/fruits.txt', enc.encode('banana\napple\ncherry\napple\ndate\n'));
    k.writeFile('/root/t/nums.txt', enc.encode('3 c\n1 a\n2 b\n10 j\n'));
    k.writeFile('/root/t/sub/a.c', enc.encode('int main(void) { return 0; }\n'));
    k.writeFile('/root/t/sub/deep/b.txt', enc.encode('deep file\n'));
    k.writeFile('/root/t/script.sh', enc.encode('#!/bb/sh\necho "script args: $# $1"\nexit 5\n'), 0o755);
  });
  after(() => t.stop());

  for (const [name, script, expect, stdin] of CHECKS) {
    it(name, async () => {
      const r = await t.exec([BB, 'sh', '-c', script], { env: ENV, cwd: '/root', stdin: stdin ?? '' });
      const detail = `script: ${script}\nstdout: ${JSON.stringify(r.stdout)}\nstderr: ${JSON.stringify(r.stderr)}`;
      if (typeof expect === 'string') assert.equal(r.stdout, expect, detail);
      else assert.match(r.stdout, expect, detail);
    });
  }

  describe('on a terminal', () => {
    let s: Session;
    const PROMPT = /\$ $/;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** Types a line at the prompt and waits until `until` shows up. */
    const type = async (line: string, until: RegExp = PROMPT): Promise<void> => {
      s.send(line);
      await s.waitFor(until);
    };
    const STEP = { timeout: 20000 };

    before(async () => {
      s = await t.session([BB, 'sh', '-i'], { env: { ...ENV, PS1: '$ ' }, cwd: '/root' });
      await s.waitFor(PROMPT);
    });

    it('line editing: history and tab completion', STEP, async () => {
      await type('echo hi $((6*7))\r', /hi 42\r?\n\$ $/);
      await type('\x1b[A\r', /hi 42\r?\n\$ $/);
      await type('cat /root/t/fru\t\r', /banana\r?\n[\s\S]*date\r?\n\$ $/);
    });

    it('line editing shows what is typed outside ASCII', STEP, async () => {
      t.kernel.mkdirp('/root/u');
      t.kernel.writeFile('/root/u/论文五.txt', enc.encode('五\n'));
      await type('echo 论文五 é\r', /echo 论文五 é\r?\n论文五 é\r?\n\$ $/);
      await type('cat /root/u/论\t\r', /\/root\/u\/论文五\.txt [^\n]*\n五\r?\n\$ $/);
    });

    it('^C interrupts the foreground job', STEP, async () => {
      s.send('sleep 10\r');
      await pause(300);
      await type('\x03');
      await type('echo status=$?\r', /status=130\r?\n\$ $/);
    });

    it('^Z stops a job, fg resumes it', STEP, async () => {
      s.send('cat\r');
      await pause(300);
      await type('\x1a', /Stopped[^\n]*\n\$ $/);
      await type('fg\r', /cat\r?\n/);
      await pause(100);
      await type('typed\r', /typed\r?\ntyped\r?\n/);
      await type('\x04');
    });

    it('vi edits a file', STEP, async () => {
      t.kernel.writeFile('/root/edit.txt', enc.encode('first line\n'));
      await type('vi /root/edit.txt\r', /first line/);
      s.send('Osecond\x1b');
      await pause(200);
      await type(':wq\r');
      await type('cat /root/edit.txt\r', /second\r?\nfirst line\r?\n\$ $/);
    });

    it('top draws a screen and quits on q', STEP, async () => {
      await type('top\r', /PID +PPID +USER/);
      await type('q');
    });

    it('exits', STEP, async () => {
      s.send('exit 3\r');
      assert.equal(await s.exit, 3 << 8);
    });
  });
});
