# The shell half of the benchmark suite, run with bash inside each runtime (run.mjs starts it).
# It times itself with $EPOCHREALTIME, so no timing program is spawned, and prints one line per
# measurement: "<name> <milliseconds> [<check>]". Data are made in $TMPDIR first, untimed.
#
#   bash suite.sh <profile> <python> [group ...]
#   profile  native | h5box | arm64 | sandbox-b: only picks where the tools are (see paths below)
#   python   the python3 to run bench.py with ("-" to leave Python out)
#   group    tools kernel python (default all three)
set -u
profile=$1 python=$2
shift 2
groups=${*:-tools kernel python}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
case $profile in
  arm64) export PATH=/a64/gnu:/a64/bin:/usr/bin:/bin ;;  # Debian's aarch64 programs, run by the translator
  *) export PATH=/usr/local/bin:/usr/bin:/bin ;;
esac
T=${TMPDIR:-/tmp}/h5bench.$RANDOM
mkdir -p "$T"
TRUE=$(command -v true)
[ "$TRUE" = true ] && TRUE=/bin/true  # bash reports its builtin; the program is what is measured

echo "info-bash ${BASH_VERSION%%(*}"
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
  esac
done
rm -rf "$T"
echo "suite-done"
