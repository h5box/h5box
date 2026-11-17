// Cases for the GNU userland (tools/userland.mjs), shared by the Node test
// (userland.test.ts) and the browser step (tests/e2e/steps/46-userland.mjs):
// the commands agents write, each a shell script run in $U after USERLAND_SETUP.
// The expected output is what the real tools print on Linux: run
//
//   node tests/integration/userland-cases.ts
//
// on a Linux host with the tools to run every case there and compare. The
// expectations come from Ubuntu 24.04 (coreutils 9.4, grep 3.11, sed 4.9,
// findutils 4.9.0, gawk 5.2.1, diffutils 3.10, patch 2.7.6, tar 1.35, make 4.3,
// xz 5.4.5, zstd 1.5.5, jq 1.7.1, procps 4.0.4, tree 2.1.1, zip 3.0, unzip 6.0,
// file 5.45, OpenSSH 9.6p1, rsync 3.2.7, util-linux 2.39 column, gettext 0.21
// envsubst, tzdata 2026e); the box has newer releases (docs/userland.md), and
// the cases avoid what changed between them.

export interface UserlandCase {
  /** The program under test: demo/apps/<app>.wasm; the case is skipped without it. */
  app: string;
  /** Files it needs besides: demo/apps/<data>.tar.gz (tools/userland.mjs); skipped without them. */
  data?: string;
  name: string;
  script: string;
  expected: string;
}

/** The environment of every case: C locale, UTC. */
export const USERLAND_ENV = 'set +e; export LC_ALL=C TZ=UTC; umask 022; cd "$U" || exit 1\n';

/** A small tree in $U (made with BusyBox or the toolbox as much as with GNU: printf, mkdir, touch). */
export const USERLAND_SETUP = String.raw`set -e
rm -rf "$U"; mkdir -p "$U"; cd "$U"
mkdir -p src/lib src/.hidden docs empty v
printf 'alpha 10\nbeta 2\ngamma 33\nalpha 7\n' > data.txt
printf 'id=abc123 x=1\nid=zz9 y=2\nnoid\n' > ids.txt
printf 'call 555-1234 now\nno number here\n(555) 999-0000\n' > phones.txt
printf 'def main():\n    return 42\n' > src/app.py
printf 'import os\n' > src/lib/util.py
printf '# notes\nTODO: fix the parser\n' > docs/notes.md
printf 'x' > src/.hidden/h.txt
printf 'v1.10\nv1.2\nv1.9\nv2.0\nv1.10.1\n' > versions.txt
printf '10K\n1M\n512\n2G\n1.5K\n' > sizes.txt
printf '1e3\n-2.5\n0.25\n7\n' > nums.txt
for f in f1 f10 f2 f1.10 f1.9; do : > v/$f; done
`;

const c = (app: string, name: string, script: string, expected: string, data?: string): UserlandCase =>
  data ? { app, name, script, expected, data } : { app, name, script, expected };

export const USERLAND_CASES: UserlandCase[] = [
  c("coreutils", "ls: version order, one per line, numeric ids and an ISO time",
    "ls -1 v; ls -1v v; touch -d '2024-01-02 03:04:05' data.txt; ls -ln --time-style=+%F data.txt; ls -p src; ls -a src/.hidden",
    "f1\nf1.10\nf1.9\nf10\nf2\nf1\nf1.9\nf1.10\nf2\nf10\n-rw-r--r-- 1 0 0 33 2024-01-02 data.txt\napp.py\nlib/\n.\n..\nh.txt\n"),
  c("coreutils", "du --max-depth, -h, -s; ls -s, ls -lh; stat %b",
    "mkdir -p dd/a/b dd/c; printf 12345 > dd/a/b/f; printf 1 > dd/c/g; head -c 5000 /dev/zero > dd/c/z; du -h --max-depth=1 dd | sort -k2; du -sh dd; du -s --block-size=1K dd/c; stat -c '%b %B %s' dd/a/b/f dd/c/z; ls -s dd/c; truncate -s 1500 h; touch -d '2024-01-02' h dd/c/z; ls -lhn --time-style=+%F h; ls -lhn --time-style=+%F dd/c/z",
    "32K\tdd\n12K\tdd/a\n16K\tdd/c\n32K\tdd\n16\tdd/c\n8 512 5\n16 512 5000\ntotal 12\n4 g\n8 z\n-rw-r--r-- 1 0 0 1.5K 2024-01-02 h\n-rw-r--r-- 1 0 0 4.9K 2024-01-02 dd/c/z\n"),
  c("coreutils", "date: -d with dates, epochs and relative items, +FORMAT",
    "date -d '2024-02-29 13:45:00' +%s; date -d @1700000000 '+%F %T %A %j'; date -d '2024-01-31 + 1 month' +%F; date -d '2024-03-10 10:00 +0800' '+%H:%M %Z'; date -d '2024-01-01 - 2 days' +%a; date -I -d @86400; date -R -d @0; date -d '2024-01-15 10:00:00 UTC' +%s; date -d '2024-01-15 +3 days' +%F; [ \"$(date -d tomorrow +%F)\" = \"$(date -d '+1 day' +%F)\" ] && echo tomorrow; [ \"$(date -d '+3 days' +%s)\" -gt \"$(date +%s)\" ] && echo later",
    "1709214300\n2023-11-14 22:13:20 Tuesday 318\n2024-03-02\n02:00 UTC\nSat\n1970-01-02\nThu, 01 Jan 1970 00:00:00 +0000\n1705312800\n2024-01-18\ntomorrow\nlater\n"),
  c("coreutils", "stat -c and touch -d",
    "touch -d '2001-02-03 04:05:06' data.txt; stat -c '%s %a %F %n %Y' data.txt; stat -c '%A %F %n' docs; stat --printf='%s\\n' ids.txt",
    "33 644 regular file data.txt 981173106\ndrwxr-xr-x directory docs\n30\n"),
  c("coreutils", "sort: -V, -h, -g, keys, -u, -r, -s",
    "sort -V versions.txt; sort -h sizes.txt; sort -g nums.txt; sort -t' ' -k2,2n data.txt; sort -u -k1,1 data.txt; sort -rs -k1,1 data.txt",
    "v1.2\nv1.9\nv1.10\nv1.10.1\nv2.0\n512\n1.5K\n10K\n1M\n2G\n-2.5\n0.25\n7\n1e3\nbeta 2\nalpha 7\nalpha 10\ngamma 33\nalpha 10\nbeta 2\ngamma 33\ngamma 33\nbeta 2\nalpha 10\nalpha 7\n"),
  c("coreutils", "seq, printf and numfmt (long double)",
    "seq 0 0.5 2; seq -w 8 10; seq -s, 5; seq 3 -1 1 | paste -sd' '; /usr/bin/printf '%.3f|%5.1e|%x|%s|%q\\n' 3.14159 12345 255 hi 'a b'; numfmt --to=iec 1048576 1536; numfmt --from=iec 1K 2M; numfmt --to=si --format=%.2f 1234567",
    "0.0\n0.5\n1.0\n1.5\n2.0\n08\n09\n10\n1,2,3,4,5\n3 2 1\n3.142|1.2e+04|ff|hi|'a b'\n1.0M\n1.5K\n1024\n2097152\n1.24M\n"),
  c("coreutils", "text: cut, tr, paste, tac, nl, uniq, wc, head, tail, fold, comm, join",
    "cut -d' ' -f2 data.txt | paste -sd+; tr a-z A-Z < data.txt | head -1; printf 'a  b   c\\n' | tr -s ' '; tac data.txt | head -2; nl -ba -w1 -s: ids.txt; cut -d' ' -f1 data.txt | sort | uniq -c; wc -lwc data.txt; wc -l data.txt ids.txt; wc -l < data.txt; head -c 5 data.txt; echo; tail -n +3 data.txt; printf 'abcdefg\\n' | fold -w3; printf 'a\\nb\\nc\\n' > x1; printf 'b\\nc\\nd\\n' > x2; comm -12 x1 x2; printf '1 a\\n2 b\\n' > j1; printf '1 x\\n2 y\\n' > j2; join j1 j2",
    "10+2+33+7\nALPHA 10\na b c\nalpha 7\ngamma 33\n1:id=abc123 x=1\n2:id=zz9 y=2\n3:noid\n      2 alpha\n      1 beta\n      1 gamma\n 4  8 33 data.txt\n 4 data.txt\n 3 ids.txt\n 7 total\n4\nalpha\ngamma 33\nalpha 7\nabc\ndef\ng\nb\nc\n1 a x\n2 b y\n"),
  c("coreutils", "checksums and encodings",
    "sha256sum data.txt; md5sum ids.txt; b2sum -l 64 data.txt; printf 'hello' | base64; printf 'aGVsbG8=' | base64 -d; echo; printf 'hello world, this is long enough to wrap the line' | base64 -w0; echo; head -c 4 data.txt | od -An -tx1; cksum data.txt; printf hi | base32",
    "44adb1df0bfedbb463f53702eacf827eb90551f479078e92b7f274e41b653a3b  data.txt\n3602a5c048eb9d91cb3da39e2a4dd2b1  ids.txt\n261a6155aa1782b1  data.txt\naGVsbG8=\nhello\naGVsbG8gd29ybGQsIHRoaXMgaXMgbG9uZyBlbm91Z2ggdG8gd3JhcCB0aGUgbGluZQ==\n 61 6c 70 68\n1182207393 33 data.txt\nNBUQ====\n"),
  c("coreutils", "files: cp -a, install -D, ln -sr, realpath, readlink, basename, dirname, truncate, split, du",
    "cp -a src copy && ls -A copy copy/.hidden; install -D -m 755 data.txt out/a/b/c && stat -c '%a %s' out/a/b/c; ln -sr data.txt out/link && readlink out/link && cat out/link | head -1; realpath --relative-to=src docs/notes.md; readlink -f src/../docs | sed \"s|^$U|U|\"; basename -s .py src/app.py; dirname src/lib/util.py; truncate -s 1K t && stat -c %s t; split -l 2 data.txt part_ && ls part_* && cat part_ab; du -b docs/notes.md; mkdir -p deep/x/y && rmdir -p deep/x/y && ls -d deep 2>&1",
    "copy:\n.hidden\napp.py\nlib\n\ncopy/.hidden:\nh.txt\n755 33\n../data.txt\nalpha 10\n../docs/notes.md\nU/docs\napp\nsrc/lib\n1024\npart_aa\npart_ab\ngamma 33\nalpha 7\n29\tdocs/notes.md\nls: cannot access 'deep': No such file or directory\n"),
  c("coreutils", "env -S, env -i, id, expr, factor, test, yes, timeout, nice",
    "env -i X=1 /usr/bin/env; env -S 'echo split args'; id -u; id -gn; expr 6 \\* 7; expr length hello; factor 360; test -d docs && echo dir; [ 2 -lt 10 ] && echo lt; yes | head -2; timeout 0.5 sleep 5; echo \"timeout $?\"; timeout -s INT 0.2 sleep 5; echo \"int $?\"; timeout 5 true; echo \"fast $?\"; nice -n 5 nice; printenv U | sed \"s|^$U|U|\"",
    "X=1\nsplit args\n0\nroot\n42\n5\n360: 2 2 2 3 3 5\ndir\nlt\ny\ny\ntimeout 124\nint 124\nfast 0\n5\nU\n"),
  c("coreutils", "dd, tee, mktemp, mv, rm, sleep, sync, tsort, shuf, sum",
    "dd if=data.txt bs=4 count=2 status=none; echo; printf 'x\\n' | tee t1 t2 > /dev/null; cat t1 t2; d=$(mktemp -d -p \"$U\" tmp.XXXX) && test -d \"$d\" && echo made; mv t1 t3; cat t3; rm -f t2 t3; ls t1 t2 t3 2>&1; sleep 0.1; sync; printf 'a b\\nb c\\n' | tsort; seq 5 | shuf -n 5 --random-source=data.txt | sort -n | paste -sd,; sum data.txt",
    "alpha 10\nx\nx\nmade\nx\nls: cannot access 't1': No such file or directory\nls: cannot access 't2': No such file or directory\nls: cannot access 't3': No such file or directory\na\nb\nc\n1,2,3,4,5\n06534     1 data.txt\n"),
  c("grep", "grep -P: digits, lookbehind, -o",
    "grep -P '\\d{3}-\\d{4}' phones.txt; grep -oP '(?<=id=)\\w+' ids.txt; grep -P '^(?!no)\\w+=' ids.txt; grep -cP '\\bno\\b' phones.txt",
    "call 555-1234 now\n(555) 999-0000\nabc123\nzz9\nid=abc123 x=1\nid=zz9 y=2\n1\n"),
  c("grep", "grep -r with --include, --exclude, --exclude-dir; -l, -n, -h, -H",
    "grep -rn --include='*.py' -e import -e return src | sort; grep -rl TODO . | sort; grep -h alpha data.txt; grep -H beta data.txt; grep -rn --include='*.py' --exclude-dir=lib -e import -e return src; grep -rl --exclude-dir=.hidden --exclude='*.md' -e x -e TODO . | sort",
    "src/app.py:2:    return 42\nsrc/lib/util.py:1:import os\n./docs/notes.md\nalpha 10\nalpha 7\ndata.txt:beta 2\nsrc/app.py:2:    return 42\n./ids.txt\n"),
  c("grep", "grep: -c, -v, -w, -x, -i, -E, -F, -m, -e, -o, context",
    "grep -c alpha data.txt; grep -v alpha data.txt; grep -w id ids.txt | head -1; grep -x noid ids.txt; grep -i ALPHA data.txt; grep -E '^(beta|gamma) ' data.txt; grep -F '(555)' phones.txt; grep -m1 alpha data.txt; grep -o '[0-9]\\+' data.txt | paste -sd,; grep -A1 beta data.txt; grep -n -B1 gamma data.txt; printf 'a\\nb\\n--\\nc\\n' | grep -C1 b",
    "2\nbeta 2\ngamma 33\nid=abc123 x=1\nnoid\nalpha 10\nalpha 7\nbeta 2\ngamma 33\n(555) 999-0000\nalpha 10\n10,2,33,7\nbeta 2\ngamma 33\n2-beta 2\n3:gamma 33\na\nb\n--\n"),
  c("grep", "grep: exit status and errors; egrep and fgrep",
    "grep -q zzz data.txt; echo \"status $?\"; grep x /nonexistent 2>&1; echo \"status $?\"; egrep 'beta|gamma' data.txt 2>&1; fgrep -c '.' nums.txt 2>&1",
    "status 1\ngrep: /nonexistent: No such file or directory\nstatus 2\nbeta 2\ngamma 33\n2\n"),
  c("sed", "sed -E with groups, ranges, delete, insert, append",
    "sed -E 's/([a-z]+) ([0-9]+)/\\2:\\1/' data.txt; sed -n '2,3p' data.txt; sed '/^alpha/d' data.txt; sed '1i\\# header' data.txt | head -2; sed '$a\\end' ids.txt | tail -2; sed -n '/beta/,/alpha/p' data.txt",
    "10:alpha\n2:beta\n33:gamma\n7:alpha\nbeta 2\ngamma 33\nbeta 2\ngamma 33\n# header\nalpha 10\nnoid\nend\nbeta 2\ngamma 33\nalpha 7\n"),
  c("sed", "sed: GNU extensions (\\u, 2g, y, N loop, -z, =, e)",
    "echo 'one two three' | sed 's/\\w\\+/\\u&/g'; echo aaaa | sed 's/a/b/2g'; echo abc | sed 'y/abc/xyz/'; sed ':a;N;$!ba;s/\\n/,/g' data.txt; printf 'a\\nb\\n' | sed -z 's/\\n/;/g'; echo; sed = ids.txt | sed 'N;s/\\n/ /'; printf 'x\\n' | sed '1e echo hi'; echo 'Hello' | sed 's/.*/\\L&/; s/^./\\U&/'",
    "One Two Three\nabbb\nxyz\nalpha 10,beta 2,gamma 33,alpha 7\na;b;\n1 id=abc123 x=1\n2 id=zz9 y=2\n3 noid\nhi\nx\nHello\n"),
  c("sed", "sed -i, -i.bak, -s, errors",
    "cp data.txt c.txt; sed -i 's/alpha/ALPHA/' c.txt; cat c.txt; sed -i.bak '1d' c.txt; ls c.txt*; head -1 c.txt.bak; sed -s -n '$p' data.txt ids.txt; sed 's/a' data.txt 2>/dev/null; echo \"status $?\"; sed 's/a' data.txt 2>&1 | cut -d, -f1; sed -n 'l' phones.txt | head -1",
    "ALPHA 10\nbeta 2\ngamma 33\nALPHA 7\nc.txt\nc.txt.bak\nALPHA 10\nalpha 7\nnoid\nstatus 1\nsed: -e expression #1\ncall 555-1234 now$\n"),
  c("find", "find: -name, -type, -printf, -maxdepth, -prune, -empty, -size, -regex",
    "find . -name '*.py' | sort; find . -type f -name '*.txt' -printf '%P %s\\n' | sort; find src -maxdepth 1 -type d | sort; find . -path ./src -prune -o -type f -name '*.md' -print; find . -empty | sort; find . -type f -size +20c -printf '%f\\n' | sort; find . -regex '.*/[a-z]+\\.py' | sort; find src -printf '%d %y %p\\n' | sort",
    "./src/app.py\n./src/lib/util.py\ndata.txt 33\nids.txt 30\nnums.txt 16\nphones.txt 48\nsizes.txt 19\nsrc/.hidden/h.txt 1\nversions.txt 29\nsrc\nsrc/.hidden\nsrc/lib\n./docs/notes.md\n./empty\n./v/f1\n./v/f1.10\n./v/f1.9\n./v/f10\n./v/f2\napp.py\ndata.txt\nids.txt\nnotes.md\nphones.txt\nversions.txt\n./src/app.py\n./src/lib/util.py\n0 d src\n1 d src/.hidden\n1 d src/lib\n1 f src/app.py\n2 f src/.hidden/h.txt\n2 f src/lib/util.py\n"),
  c("find", "find: -newer, -mtime, -perm, -exec, -delete, ! and -o",
    "touch -d '2000-01-01' old; touch -d '2030-01-01' new; find . -maxdepth 1 -newer old ! -newer new -name '*.txt' | sort | head -3; find . -maxdepth 1 -name old -mtime +1000; chmod 755 src/app.py; find . -perm -u+x -type f; find . -name '*.py' -exec wc -l {} + | sort; find . -name 'f1*' -path './v/*' -delete; ls v; find . \\( -name '*.md' -o -name '*.py' \\) -printf '%f\\n' | sort",
    "./data.txt\n./ids.txt\n./nums.txt\n./old\n./src/app.py\n 1 ./src/lib/util.py\n 2 ./src/app.py\n 3 total\nf2\napp.py\nnotes.md\nutil.py\n"),
  c("xargs", "xargs: -0, -n, -I, -P, -r, -t, -d",
    "find . -name '*.py' -print0 | xargs -0 grep -l import; printf '1\\n2\\n3\\n' | xargs -n1 echo item; printf 'a b\\nc\\n' | xargs -I{} echo '<{}>'; seq 1 6 | xargs -P3 -n1 sh -c 'echo $0' | sort -n | paste -sd,; xargs -r echo none < /dev/null; echo \"status $?\"; printf 'x\\n' | xargs -t echo 2>&1; printf 'a,b,c' | xargs -d, -n2; echo a b c | xargs -n2 sh -c 'exit 0'; echo \"status $?\"; echo a | xargs sh -c 'exit 3'; echo \"status $?\"",
    "./src/lib/util.py\nitem 1\nitem 2\nitem 3\n<a b>\n<c>\n1,2,3,4,5,6\nstatus 0\necho x\nx\na b\nc\nstatus 0\nstatus 123\n"),
  c("gawk", "awk: fields, sums, printf, -v, -F, NR",
    "awk '{s+=$2} END {print s, NR}' data.txt; awk -v x=5 '$2 > x {print $1}' data.txt; awk -F= '{print $2}' ids.txt | awk '{print $1}'; awk 'BEGIN {printf \"%.2f|%5s|%-3d|%c\\n\", 3.14159, \"ab\", 7, 65}'; awk 'NR==2' data.txt; awk 'BEGIN {OFS=\"-\"} {$1=$1; print}' data.txt | head -2; awk 'length($0) > 8' phones.txt",
    "52 4\nalpha\ngamma\nalpha\nabc123\nzz9\n\n3.14|   ab|7  |A\nbeta 2\nalpha-10\nbeta-2\ncall 555-1234 now\nno number here\n(555) 999-0000\n"),
  c("gawk", "gawk: gensub, asort, match with an array, strftime, tolower, split, BEGINFILE",
    "awk '{print gensub(/([a-z]+) ([0-9]+)/, \"\\\\2=\\\\1\", \"g\")}' data.txt | head -2; awk '{a[NR]=$2} END {n=asort(a); for (i=1;i<=n;i++) printf \"%s \", a[i]; print \"\"}' data.txt; awk 'match($0, /([0-9]{3})-([0-9]{4})/, m) {print m[1], m[2]}' phones.txt; awk 'BEGIN {print strftime(\"%Y-%m-%d %H:%M\", 86400, 1)}'; echo HeLLo | awk '{print tolower($0), toupper($0)}'; echo a:b:c | awk '{n=split($0, p, \":\"); print n, p[3]}'; awk 'BEGINFILE {print FILENAME} ENDFILE {print FNR}' data.txt ids.txt",
    "10=alpha\n2=beta\n2 7 10 33 \n555 1234\n999 0000\n1970-01-02 00:00\nhello HELLO\n3 c\ndata.txt\n4\nids.txt\n3\n"),
  c("diff", "diff: normal, -u with labels, -r, -q, -y, exit status; cmp, diff3",
    "printf 'a\\nb\\nc\\n' > x1; printf 'a\\nB\\nc\\nd\\n' > x2; diff x1 x2; echo \"status $?\"; diff -u --label old --label new x1 x2; diff -q x1 x2; diff x1 x1; echo \"same $?\"; mkdir -p ra rb; cp x1 ra/f; cp x2 rb/f; echo only > ra/g; diff -r ra rb; diff -y -W 20 x1 x2; cmp x1 x2; echo \"cmp $?\"; printf 'a\\nb\\nX\\n' > x3; diff3 x1 x2 x3",
    "2c2\n< b\n---\n> B\n3a4\n> d\nstatus 1\n--- old\n+++ new\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d\nFiles x1 and x2 differ\nsame 0\ndiff -r ra/f rb/f\n2c2\n< b\n---\n> B\n3a4\n> d\nOnly in ra: g\na\ta\nb     |\tB\nc\tc\n      >\td\nx1 x2 differ: char 3, line 2\ncmp 1\n====\n1:2,3c\n  b\n  c\n2:2,4c\n  B\n  c\n  d\n3:2,3c\n  b\n  X\n"),
  c("patch", "patch: apply, -R, --dry-run, -p1, a reject",
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nB\\nc\\n' > g; diff -u --label a/f --label b/f f g > p.diff; patch --dry-run -p1 < p.diff; patch -p1 < p.diff; cat f; patch -R -p1 < p.diff; cat f; printf 'x\\ny\\n' > f; patch -p1 < p.diff; echo \"status $?\"; ls f*",
    "checking file f\npatching file f\na\nB\nc\npatching file f\na\nb\nc\npatching file f\nHunk #1 FAILED at 1.\n1 out of 1 hunk FAILED -- saving rejects to file f.rej\nstatus 1\nf\nf.orig\nf.rej\n"),
  c("tar", "tar: -czf, -cJf, --zstd, -tvf, --exclude, -C, -x",
    "mkdir -p pkg/sub; echo one > pkg/a.txt; echo two > pkg/sub/b.py; echo skip > pkg/c.log; touch -d '2024-05-06 07:08:09' pkg pkg/a.txt pkg/sub pkg/sub/b.py pkg/c.log; tar -czf p.tgz --exclude='*.log' pkg && tar -tzf p.tgz | sort; tar -cJf p.txz pkg && tar -tJf p.txz | sort | head -2; tar --zstd -cf p.tzst -C pkg sub && tar --zstd -tf p.tzst; tar -cf p.tar --owner=0 --group=0 --numeric-owner pkg/a.txt && tar -tvf p.tar; mkdir out && tar -xzf p.tgz -C out && cat out/pkg/sub/b.py && ls out/pkg",
    "pkg/\npkg/a.txt\npkg/sub/\npkg/sub/b.py\npkg/\npkg/a.txt\nsub/\nsub/b.py\n-rw-r--r-- 0/0               4 2024-05-06 07:08 pkg/a.txt\ntwo\na.txt\nsub\n"),
  c("make", "make: rules, variables, pattern rules, -n, -C, -j, a missing target",
    "printf 'CC=echo cc\\nall: a.o b.o\\n\\t@echo link $^\\n%%.o: %%.c\\n\\t@$(CC) -c $< -o $@\\nclean:\\n\\t@echo clean\\n.PHONY: all clean\\n' > Makefile; touch a.c b.c; make; make -n clean; make -s -j2 all; mkdir -p sub && printf 'x:\\n\\t@echo in sub\\n' > sub/Makefile && make --no-print-directory -C sub x; make nothing 2>&1; echo \"status $?\"; printf 'V := $(wildcard *.c)\\nall:\\n\\t@echo $(sort $(V)) $(words $(V)) $(patsubst %%.c,%%.o,$(V))\\n' > M2 && make -f M2",
    "cc -c a.c -o a.o\ncc -c b.c -o b.o\nlink a.o b.o\necho clean\ncc -c a.c -o a.o\ncc -c b.c -o b.o\nlink a.o b.o\nin sub\nmake: *** No rule to make target 'nothing'.  Stop.\nstatus 2\na.c b.c 2 a.o b.o\n"),
  c("xz", "xz, unxz, xzcat, zstd: round trips and integrity",
    "seq 1 1000 > n.txt; xz -k n.txt && xz -t n.txt.xz && xzcat n.txt.xz | tail -1; unxz -c n.txt.xz | wc -l; xz -dc n.txt.xz | sha256sum | cut -c1-16; zstd -q n.txt -o n.zst && zstd -t -q n.zst && zstd -dc n.zst | tail -1; zstdcat n.zst | wc -l; echo hi | xz | xz -d; echo hi | zstd | zstd -d",
    "1000\n1000\n67d4ff71d43921d5\n1000\n1000\nhi\nhi\n"),
  c("jq", "jq: paths, select, map, keys, -r, --arg, @csv, @base64, regex, sort_by, group_by, -s, -n, errors",
    "J='{\"users\":[{\"name\":\"ann\",\"age\":31,\"tags\":[\"a\",\"b\"]},{\"name\":\"bob\",\"age\":25,\"tags\":[]},{\"name\":\"cy\",\"age\":31}]}'; echo \"$J\" | jq -c '.users[] | select(.age > 30) | .name'; echo \"$J\" | jq -c '[.users[].age] | add, max, length'; echo \"$J\" | jq -r '.users[0] | keys | join(\",\")'; echo \"$J\" | jq -r --arg n bob '.users[] | select(.name == $n) | .age'; echo \"$J\" | jq -r '.users[] | [.name, .age] | @csv'; echo \"$J\" | jq -r '.users[0].name | @base64'; echo \"$J\" | jq -c '[.users[] | select(.name | test(\"^[ab]\"))] | map(.name)'; echo \"$J\" | jq -c '.users | sort_by(-.age, .name) | map(.name)'; echo \"$J\" | jq -c '.users | group_by(.age) | map({age: .[0].age, n: length})'; echo \"$J\" | jq -c '.users[1].tags // \"none\", (.users[2].tags // \"none\")'; printf '1\\n2\\n3\\n' | jq -s -c 'map(. * 10)'; jq -n -c '{a: (1 + 2), b: [range(3)], c: (\"x\" | ascii_upcase)}'; echo \"$J\" | jq -c 'paths(type == \"number\")' | head -2; echo '{bad' | jq . 2>&1 | head -1; echo \"status $?\"; echo '{\"a\":1}' | jq -e '.b'; echo \"e $?\"",
    "\"ann\"\n\"cy\"\n87\n31\n3\nage,name,tags\n25\n\"ann\",31\n\"bob\",25\n\"cy\",31\nYW5u\n[\"ann\",\"bob\"]\n[\"ann\",\"cy\",\"bob\"]\n[{\"age\":25,\"n\":1},{\"age\":31,\"n\":2}]\n[]\n\"none\"\n[10,20,30]\n{\"a\":3,\"b\":[0,1,2],\"c\":\"X\"}\n[\"users\",0,\"age\"]\n[\"users\",1,\"age\"]\njq: parse error: Invalid numeric literal at line 2, column 0\nstatus 0\nnull\ne 1\n"),
  c("ps", "ps, pgrep, pkill, free, uptime: headers, selections, exit status",
    "ps aux | head -1 | tr -s ' '; ps -ef | head -1 | tr -s ' '; ps -p $$ -o pid= -o comm= | sed \"s/^ *$$ /PID /\"; ps -o user= -p $$; /usr/bin/sleep 30 & s=$!; pgrep -x sleep > /dev/null && echo found; pkill -x sleep; wait $s; echo \"killed $?\"; pgrep -x no-such-program; echo \"pgrep $?\"; free | head -1 | tr -s ' '; free -h | awk 'NR==2 {print $1}'; uptime | grep -c 'load average'",
    "USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nUID PID PPID C STIME TTY TIME CMD\nPID sh\nroot\nfound\nkilled 143\npgrep 1\n total used free shared buff/cache available\nMem:\n1\n"),
  c("tree", "tree: -L, -d, -a, -I, --noreport, -J",
    "tree src; tree -L 1 --noreport .| grep -c .; tree -d src; tree -a --noreport src; tree -I '*.py' --noreport src",
    "src\n|-- app.py\n`-- lib\n    `-- util.py\n\n2 directories, 2 files\n11\nsrc\n`-- lib\n\n2 directories\nsrc\n|-- .hidden\n|   `-- h.txt\n|-- app.py\n`-- lib\n    `-- util.py\nsrc\n`-- lib\n"),
  c("coreutils", "date with named time zones (tzdata)",
    "TZ=Asia/Shanghai date -d @0 '+%F %T %Z %z'; TZ=America/New_York date -d '2024-07-01 12:00 UTC' '+%F %T %Z'; TZ=America/New_York date -d '2024-01-01 12:00 UTC' '+%T %Z'; date -u -d 'TZ=\"Europe/Paris\" 2024-01-01 00:00' '+%F %H:%M'; TZ=Asia/Kolkata date -d @0 +%z; TZ=Australia/Lord_Howe date -d '2024-01-15 00:00 UTC' '+%H:%M %Z'; ls /usr/share/zoneinfo/Europe/London > /dev/null && echo zone",
    "1970-01-01 08:00:00 CST +0800\n2024-07-01 08:00:00 EDT\n07:00:00 EST\n2023-12-31 23:00\n+0530\n11:00 +11\nzone\n", "tzdata"),
  c("envsubst", "envsubst: all variables, a list of them",
    "export NAME=box N=3; echo 'hello $NAME ${N} $UNSET!' | envsubst; echo 'a $NAME b $N' | envsubst '$NAME'; envsubst -v 'x $A ${B}'",
    "hello box 3 !\na box b $N\nA\nB\n"),
  c("column", "column: -t, -s, -o, -N, -J",
    "printf 'name age\\nann 31\\nbobby 5\\n' | column -t; printf 'a,b,c\\n1,22,333\\n' | column -t -s, -o ' | '; printf 'x 1\\ny 22\\n' | column -t -N KEY,VAL; printf 'x 1\\ny 22\\n' | column -t -N key,val -J",
    "name   age\nann    31\nbobby  5\na | b  | c\n1 | 22 | 333\nKEY  VAL\nx    1\ny    22\n{\n   \"table\": [\n      {\n         \"key\": \"x\",\n         \"val\": \"1\"\n      },{\n         \"key\": \"y\",\n         \"val\": \"22\"\n      }\n   ]\n}\n"),
  c("zip", "zip and unzip: -r, -l, -p, -d, -o, zipinfo -1, a missing archive",
    "mkdir -p z/sub; echo one > z/a.txt; echo two > z/sub/b.txt; touch -d '2024-05-06 07:08:09' z/a.txt z/sub/b.txt z/sub z; zip -q -r -X z.zip z && unzip -l z.zip | sed -n '1,3p;$p'; unzip -l z.zip | grep ' z/' | sort; unzip -p z.zip z/sub/b.txt; mkdir u && unzip -q z.zip -d u && find u | sort; unzip -q -o z.zip -d u && echo again; zipinfo -1 z.zip | sort; unzip -l nothere.zip 2>&1 | head -2; echo \"status $?\"; echo add > z/new.txt; zip -q z.zip z/new.txt && unzip -Z1 z.zip | tail -1",
    "Archive:  z.zip\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n        8                     4 files\n        0  2024-05-06 07:08   z/\n        0  2024-05-06 07:08   z/sub/\n        4  2024-05-06 07:08   z/a.txt\n        4  2024-05-06 07:08   z/sub/b.txt\ntwo\nu\nu/z\nu/z/a.txt\nu/z/sub\nu/z/sub/b.txt\nagain\nz/\nz/a.txt\nz/sub/\nz/sub/b.txt\nunzip:  cannot find or open nothere.zip, nothere.zip.zip or nothere.zip.ZIP.\nstatus 0\nz/new.txt\n"),
  c("file", "file: text, scripts, empty, directories, ELF-less binaries, MIME types",
    "printf '#!/bin/sh\\necho hi\\n' > s.sh; printf '#!/usr/bin/env python3\\nprint(1)\\n' > s.py; echo iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg== | base64 -d > i.png; printf 'GIF89a' > i.gif; : > e; printf '{\"a\": 1}\\n' > j.json; file data.txt s.sh e docs; file -b s.py; file -b i.png i.gif; file --mime-type -b data.txt j.json e; gzip -c data.txt > d.gz && file -b d.gz | cut -d, -f1",
    "data.txt: ASCII text\ns.sh:     POSIX shell script, ASCII text executable\ne:        empty\ndocs:     directory\nPython script, ASCII text executable\nPNG image data, 1 x 1, 8-bit/color RGBA, non-interlaced\nGIF image data, version 89a,\ntext/plain\napplication/json\ninode/x-empty\ngzip compressed data\n"),
  // OpenSSH 10 logs that no pseudo-terminal will be allocated before it prints -G (9.6 does not).
  c("ssh-keygen", "ssh-keygen and ssh -G (no network)",
    "ssh-keygen -q -t ed25519 -N '' -C me@box -f k && ssh-keygen -l -f k.pub | awk '{print $1, $3, $4}'; head -c 11 k.pub; echo; ssh-keygen -y -f k | cut -d' ' -f1; ssh -G -p 2222 -l bob example.com 2>/dev/null | grep -E '^(user|hostname|port) '",
    "256 me@box (ED25519)\nssh-ed25519\nssh-ed25519\nuser bob\nhostname example.com\nport 2222\n"),
  c("rsync", "rsync: -a, -i, --exclude, --delete, --dry-run",
    "rsync -a src/ dst/ && find dst | sort; echo new > src/new.txt; rm dst/app.py; rsync -ai --exclude='.hidden' src/ dst/ | grep -v ' \\./$' | sort; echo stray > dst/stray; rsync -a --delete --dry-run -i src/ dst/ | grep -v ' \\./$' | sort; rsync -a --delete src/ dst/ && ls dst",
    "dst\ndst/.hidden\ndst/.hidden/h.txt\ndst/app.py\ndst/lib\ndst/lib/util.py\n>f+++++++++ app.py\n>f+++++++++ new.txt\n*deleting   stray\napp.py\nlib\nnew.txt\n"),
];

// Runs every case on this host (Linux with the GNU tools) and reports the ones whose output differs.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const U = fs.mkdtempSync(path.join(os.tmpdir(), 'userland-'));
  let failed = 0;
  for (const k of USERLAND_CASES) {
    const out = spawnSync('sh', ['-c', `${USERLAND_SETUP}\n${USERLAND_ENV}${k.script}`], { env: { ...process.env, U }, encoding: 'utf8' }).stdout;
    if (out !== k.expected) {
      failed++;
      console.log(`${k.app}: ${k.name}\n  expected ${JSON.stringify(k.expected)}\n  real     ${JSON.stringify(out)}`);
    }
  }
  fs.rmSync(U, { recursive: true, force: true });
  console.log(`${USERLAND_CASES.length - failed} of ${USERLAND_CASES.length} cases print what this host prints`);
  process.exitCode = failed ? 1 : 0;
}
