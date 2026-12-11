# The shell half of the benchmark suite, run with bash inside each runtime (run.mjs starts it).
# It times itself with $EPOCHREALTIME, so no timing program is spawned, and prints one line per
# measurement: "<name> <milliseconds> [<check>]". Data are made in $TMPDIR first, untimed.
#
#   bash suite.sh <profile> <python> [group ...]
#   profile  native | native-arm64 | h5box | arm64: only picks where the tools are (see paths below)
#   python   the python3 to run bench.py with ("-" to leave Python out)
#   group    tools kernel python (default all three)
set -u
profile=$1 python=$2
shift 2
groups=${*:-tools kernel python}
case $profile in
  arm64) export PATH=/a64/gnu:/a64/bin:/usr/bin:/bin ;;  # Debian's aarch64 programs, run by the translator
  native-arm64) export PATH="${BENCH_A64_GNU:?BENCH_A64_GNU required}:/usr/local/bin:/usr/bin:/bin" ;;
  *) export PATH=/usr/local/bin:/usr/bin:/bin ;;
esac
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
T=${TMPDIR:-/tmp}/h5bench.$RANDOM
mkdir -p "$T"
TRUE=$(type -P true 2>/dev/null || true)
[ -z "$TRUE" ] && TRUE=/bin/true  # bash reports its builtin on command -v; the external program is measured
AWK=$(command -v gawk 2>/dev/null || command -v awk)
SCALE=${BENCH_SCALE:-full}

echo "info-bash ${BASH_VERSION%%(*}"
echo "info-gawk $($AWK --version 2>/dev/null | head -n 1 || echo unknown)"
if command -v git >/dev/null 2>&1; then echo "info-git $(git --version 2>/dev/null || echo unknown)"; fi
ms() { local a=${1/./} b=${2/./}; echo $(( (10#$b - 10#$a) / 1000 )).$(( (10#$b - 10#$a) / 100 % 10 )); }
# t <name> <command line>: runs it in this shell (eval) with output discarded unless it is the check.
t() {
  local name=$1 s e out
  shift
  s=$EPOCHREALTIME
  out=$(eval "$1" 2>&1)
  e=$EPOCHREALTIME
  out=${out##*$'\n'}
  echo "$name $(ms "$s" "$e") ${out// /_}"
}

for g in $groups; do
  case $g in
  tools)
    # Real programs on real data: compression, sorting, hashing, awk.
    seq 1 2000000 >"$T/n.txt"            # 14.9 MB of numbers
    head -c 4000000 "$T/n.txt" >"$T/n4.txt"
    dd if=/dev/zero bs=65536 count=1024 2>/dev/null | tr '\0' 'x' >"$T/x64" # 64 MiB
    t gzip       "gzip -c '$T/n.txt' | gzip -dc | md5sum"
    t xz         "xz -3 -c '$T/n4.txt' | xz -dc | md5sum"
    if command -v zstd >/dev/null; then t zstd "zstd -q -3 -c '$T/n.txt' | zstd -q -dc | md5sum"; fi
    t sort       "sort -r '$T/n.txt' | md5sum"
    t sha256     "sha256sum <'$T/x64'"
    t awk        "awk 'BEGIN { s = 0; for (i = 0; i < 3000000; i++) s += i % 7; print s }'"
    t awk-fields "awk '{ s += \$1 % 13 } END { print s }' '$T/n.txt'"
    t sed        "sed -e 's/1/one/g' -e 's/^9/nine/' '$T/n.txt' | md5sum"
    t grep       "grep -c -E '^(12|7.*7)[0-9]*5\$' '$T/n.txt'"
    rm -f "$T/n.txt" "$T/n4.txt" "$T/x64"
    ;;
  kernel)
    # Paths that live in the kernel: starting processes, pipes, files, small reads.
    t spawn-300     "for i in \$(seq 300); do '$TRUE'; done; echo ok"
    t fork-300      "for i in \$(seq 300); do ( : ); done; echo ok"
    t pipe-256m     "dd if=/dev/zero bs=65536 count=4096 2>/dev/null | cat | wc -c"
    t write-256m    "dd if=/dev/zero of='$T/f' bs=65536 count=4096 2>/dev/null; wc -c <'$T/f'"
    t read-256m     "cat '$T/f' | wc -c"
    rm -f "$T/f"
    t files-2000    "mkdir '$T/d'; for i in \$(seq 2000); do echo \$i >'$T/d/f'\$i; done; ls '$T/d' | wc -l"
    t stat-2000     "for i in \$(seq 2000); do [ -f '$T/d/f'\$i ]; done; echo ok"
    t rm-2000       "rm -r '$T/d'; echo ok"
    t read-lines    "seq 20000 | while read -r x; do :; done; echo ok"   # bash reads a pipe a byte at a time
    t bash-loop-20k  "i=0; while [ \$i -lt 20000 ]; do i=\$((i + 1)); done; echo \$i"
    t bash-loop-100k "i=0; while [ \$i -lt 100000 ]; do i=\$((i + 1)); done; echo \$i"
    # BusyBox ash: the default shell of the h5box image; Alpine's aarch64 one through its ld.so elsewhere
    bb=
    if [ "$profile" = h5box ]; then bb=/bin/busybox
    elif [ -x /a64/bin/busybox ]; then bb="/a64/lib/ld-musl-aarch64.so.1 /a64/bin/busybox"; fi
    if [ -n "$bb" ]; then
      t ash-loop-5k   "$bb sh -c 'i=0; while [ \$i -lt 5000 ]; do i=\$((i + 1)); done; echo \$i'"
      t ash-loop-20k  "$bb sh -c 'i=0; while [ \$i -lt 20000 ]; do i=\$((i + 1)); done; echo \$i'"
    fi
    ;;
  python)
    [ "$python" = - ] && continue
    t py-start "for i in 1 2 3 4 5; do '$python' -c pass; done; echo ok"
    t py-start-site "'$python' -c 'import json, re, sqlite3, decimal, datetime; print(1)'"
    "$python" "$here/py/bench.py"
    ;;
  ci-tools)
    # Public CI finalized CLI + Git workloads (9 items): uses gawk on both sides, 5x grep, deterministic 400-file git repo.
    # git-workflow-5x: the whole status×20 + diff + log block GIT_ROUNDS times (one round ran under 100 ms natively and was always noisy);
    # sed-3x: three passes over the same file (one pass swung by half in h5box from run to run).
    if [ "$SCALE" = small ]; then
      N_SEQ=100000; N4_BYTES=200000; AWK_N=150000; GREP_R=2; GIT_DIRS=4; GIT_FILES=10; GIT_STATUS_R=4; GIT_ROUNDS=2
    else
      N_SEQ=2000000; N4_BYTES=4000000; AWK_N=3000000; GREP_R=5; GIT_DIRS=20; GIT_FILES=20; GIT_STATUS_R=20; GIT_ROUNDS=5
    fi
    seq 1 "$N_SEQ" >"$T/n.txt"
    head -c "$N4_BYTES" "$T/n.txt" >"$T/n4.txt"
    t gzip       "gzip -c '$T/n.txt' | gzip -dc | md5sum"
    t xz         "xz -3 -c '$T/n4.txt' | xz -dc | md5sum"
    t zstd       "zstd -q -3 -c '$T/n.txt' | zstd -q -dc | md5sum"
    t sort       "sort -r '$T/n.txt' | md5sum"
    t awk        "'$AWK' 'BEGIN { s = 0; for (i = 0; i < $AWK_N; i++) s += i % 7; print s }'"
    t awk-fields "'$AWK' '{ s += \$1 % 13 } END { print s }' '$T/n.txt'"
    t sed-3x     "for r in 1 2 3; do sed -e 's/1/one/g' -e 's/^9/nine/' '$T/n.txt'; done | md5sum"
    t grep       "s=0; for r in \$(seq $GREP_R); do c=\$(grep -c -E '^(12|7.*7)[0-9]*5\$' '$T/n.txt'); s=\$((s + c)); done; echo \$s"
    rm -f "$T/n.txt" "$T/n4.txt"
    if [ "${BENCH_SKIP_GIT:-0}" != 1 ]; then
      # Deterministic Git repo (untimed setup, fixed dates/identities so commit SHAs and diffs match across hosts).
      mkdir -p "$T/repo"
      (
        cd "$T/repo"
        export HOME="$T"
        export GIT_CONFIG_NOSYSTEM=1
        export GIT_AUTHOR_NAME=Bench GIT_AUTHOR_EMAIL=bench@example.invalid
        export GIT_COMMITTER_NAME=Bench GIT_COMMITTER_EMAIL=bench@example.invalid
        export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
        for d in $(seq 0 $((GIT_DIRS - 1))); do
          mkdir -p "pkg$d"
          for f in $(seq 0 $((GIT_FILES - 1))); do
            printf 'export const v = %d;\n' $((d * 31 + f)) >"pkg$d/m$f.js"
          done
        done
        git init -q -b main
        git add -A
        git commit -q -m c0
        for c in 1 2 3 4; do
          for d in $(seq 0 $((GIT_DIRS - 1))); do
            printf '// %d\n' "$c" >>"pkg$d/m$c.js"
          done
          git add -A
          git commit -q -m "c$c"
        done
        printf 'edit\n' >pkg1/m1.js
        # Backdate the work tree and refresh the index: files written in the same second as the index are "racily
        # clean", so whether a timed status re-reads them depended on the clock (the old one-round item was bimodal).
        touch -t 202601010000.00 $(git ls-files)
        git update-index -q --refresh >/dev/null || true
      )
      t git-workflow-5x "for r in \$(seq $GIT_ROUNDS); do for i in \$(seq $GIT_STATUS_R); do git -C '$T/repo' status --short; done; git -C '$T/repo' diff --stat; git -C '$T/repo' log --oneline -5; done | md5sum"
      rm -rf "$T/repo"
    fi
    ;;
  ci-kernel)
    # Public CI finalized kernel-path workloads (10 items): native TMPDIR is /dev/shm tmpfs.
    # files-20000 / rm-20000: FILE_DIRS directories of N_FILES files each, so every directory keeps the old size;
    # read-256m-4x: the written file read four times in one cat (one read took about 120 ms natively, too short for a steady ratio).
    if [ "$SCALE" = small ]; then
      N_SPAWN=20; N_FORK=20; IO_BLOCKS=256; N_FILES=200; FILE_DIRS=2; STAT_R=2; N_LINES=2000; N_LOOP=10000
    else
      N_SPAWN=300; N_FORK=300; IO_BLOCKS=4096; N_FILES=2000; FILE_DIRS=10; STAT_R=5; N_LINES=20000; N_LOOP=100000
    fi
    t spawn-300     "for i in \$(seq $N_SPAWN); do '$TRUE'; done; echo ok"
    t fork-300      "for i in \$(seq $N_FORK); do ( : ); done; echo ok"
    t pipe-256m     "dd if=/dev/zero bs=65536 count=$IO_BLOCKS 2>/dev/null | cat | wc -c"
    t write-256m    "dd if=/dev/zero of='$T/f' bs=65536 count=$IO_BLOCKS 2>/dev/null; wc -c <'$T/f'"
    t read-256m-4x  "cat '$T/f' '$T/f' '$T/f' '$T/f' | wc -c"
    rm -f "$T/f"
    t files-20000   "n=0; for d in \$(seq $FILE_DIRS); do mkdir '$T/d'\$d; for i in \$(seq $N_FILES); do echo \$i >'$T/d'\$d/f\$i; done; c=\$(ls '$T/d'\$d | wc -l); n=\$((n + c)); done; echo \$n"
    t stat-10000    "for r in \$(seq $STAT_R); do for i in \$(seq $N_FILES); do [ -f '$T/d1/f'\$i ]; done; done; echo ok"
    t rm-20000      "rm -r '$T'/d*; echo ok"
    t read-lines    "seq $N_LINES | while read -r x; do :; done; echo ok"
    t bash-loop-100k "i=0; while [ \$i -lt $N_LOOP ]; do i=\$((i + 1)); done; echo \$i"
    ;;
  ci-python)
    [ "$python" = - ] && continue
    if [ "$SCALE" = small ]; then PY_R=2; else PY_R=5; fi
    t py-start      "for i in \$(seq $PY_R); do '$python' -c pass; done; echo ok"
    t py-start-site "s=0; for i in \$(seq $PY_R); do c=\$('$python' -c 'import json, re, sqlite3, decimal, datetime; print(1)'); s=\$((s + c)); done; echo \$s"
    BENCH_SCALE="$SCALE" "$python" "$here/py/bench.py" || exit $?
    ;;
  ci-showcase)
    # ARM64 lane showcase, never ranked (bench/ci/stats.mjs takeShowcase): Debian's sha256sum hashes with OpenSSL, which
    # picks the SHA2 instructions when AT_HWCAP offers them (h5box's translator does since v0.11); OPENSSL_armcap=0x1
    # (NEON only) keeps them out on both sides for the control row.
    if [ "$SCALE" = small ]; then SHA_BLOCKS=256; else SHA_BLOCKS=4096; fi
    dd if=/dev/zero of="$T/sha" bs=65536 count="$SHA_BLOCKS" 2>/dev/null # 256 MiB
    t sha256sum       "sha256sum <'$T/sha'"
    t sha256sum-noext "OPENSSL_armcap=0x1 sha256sum <'$T/sha'"
    rm -f "$T/sha"
    ;;
  ci-parallel)
    # Public CI multi-core scaling: one job alone, then 4 copies of it at once (bench/ci/highlights.mjs turns
    # the pair into 4 × T(1) / T(4)). Each copy reads the same input and writes its own output files.
    if [ "$SCALE" = small ]; then N_SEQ=100000; X_BLOCKS=128; else N_SEQ=1000000; X_BLOCKS=2048; fi
    seq 1 "$N_SEQ" >"$T/p.txt"                                                     # 6.9 MB of numbers
    dd if=/dev/zero bs=65536 count="$X_BLOCKS" 2>/dev/null | tr '\0' 'x' >"$T/px" # 128 MiB
    pgz() { gzip -c <"$T/p.txt" >"$T/pz$1" && gzip -dc <"$T/pz$1" | md5sum >"$T/pm$1"; }
    psha() { sha256sum <"$T/px" >"$T/ps$1"; }
    t gzip-1   "pgz 1; cat '$T/pm1'"
    t gzip-4   "pgz 1 & pgz 2 & pgz 3 & pgz 4 & wait; cat '$T/pm1' '$T/pm2' '$T/pm3' '$T/pm4' | md5sum"
    t sha256-1 "psha 1; cat '$T/ps1'"
    t sha256-4 "psha 1 & psha 2 & psha 3 & psha 4 & wait; cat '$T/ps1' '$T/ps2' '$T/ps3' '$T/ps4' | md5sum"
    rm -f "$T"/p.txt "$T"/px "$T"/pz? "$T"/pm? "$T"/ps?
    ;;
  esac
done
rm -rf "$T"
echo "suite-done"
