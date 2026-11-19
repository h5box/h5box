#!/bin/sh
# Builds the dynamic-loading prototype (docs/dynamic-loading.md): the main
# test program, the side modules, and the toolchain probes of question 1.
# Runs in the C toolchain image, from the repository root:
#
#   SQLITE_TARBALL=/work/src/sqlite-autoconf-3540100.tar.gz \
#     tools/toolchain/run.sh prototypes/dynamic-loading/build.sh [out-dir]
#
# out-dir (default prototypes/dynamic-loading/out) receives:
#   dltest.wasm, benchmain.wasm         main programs (not yet prepared)
#   lib/*.so                            side modules (not yet prepared)
#   probe/probe.log                     every probe: command, output, ok/FAILED
#   probe/*.txt                         driver lines, exports, disassembly
# Nothing here is used by the product; prepare.mjs and run.ts take it on.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/out}
mkdir -p "$out/lib" "$out/probe" "$out/obj"
out=$(cd "$out" && pwd)
log="$out/probe/probe.log"
: >"$log"
c="$here/c"
llvm=/opt/llvm/bin
sysroot=/opt/wali/sysroot
T="--target=wasm32-unknown-linux-muslwali --sysroot=$sysroot"
jobs=${JOBS:-$(nproc)}

note() { echo "== $*" | tee -a "$log"; }
# try NAME CMD...: runs CMD, logs it with its output and whether it worked.
try() {
  name=$1
  shift
  echo "-- $name: $*" >>"$log"
  if "$@" >>"$log" 2>&1; then
    echo "   ok      $name" | tee -a "$log"
    return 0
  fi
  echo "   FAILED  $name" | tee -a "$log"
  return 1
}

note "toolchain"
try version $llvm/clang --version
try wasm-ld-version $llvm/wasm-ld --version


# --- compiling and linking side modules ----------------------------------------
# Position-independent code: wali-cc in compile mode (-pthread: atomics and
# bulk memory, which a module sharing the main program's memory needs). The
# WALI target compiles with hidden visibility by default (clang's wasm
# driver passes -fvisibility=hidden); a shared library's symbols must be
# default, or nothing is exported.
pic() { wali-cc -O2 -fPIC -fvisibility=default "$@"; }
# compiler-rt (long double, __int128): the main program does not export it, so each side module links it in.
rt=$($llvm/clang $T -print-libgcc-file-name)
# What the loader needs exported: the constructors (otherwise wasm-ld drops them
# and __wasm_call_ctors is empty) and TLS set-up for threads after the first.
side_exports="-Wl,--export-if-defined=__wasm_call_ctors -Wl,--export-if-defined=__wasm_init_tls -Wl,--export-if-defined=__tls_size -Wl,--export-if-defined=__tls_align -Wl,--export-if-defined=__tls_base"

note "side module: how the driver links -shared"
try driver-shared $llvm/clang $T -shared -fPIC -### -o "$out/obj/x.so" "$c/libdep.c"
$llvm/clang $T -shared -fPIC -### -o "$out/obj/x.so" "$c/libdep.c" >"$out/probe/driver-shared.txt" 2>&1

pic -c "$c/libbasic.c" -o "$out/obj/libbasic.o"
wali-cc -O2 -fPIC -c "$c/libbasic.c" -o "$out/obj/libbasic-hidden.o"
# wali-cc as it is, and clang: the driver links crt1-reactor.o and --entry
# _initialize for -shared, so --no-entry and -nostdlib (the libc is the main program's).
try link-wali-cc-shared wali-cc -shared -o "$out/obj/libbasic-a.so" "$out/obj/libbasic.o"
try link-clang-no-entry $llvm/clang $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libbasic-0.so" "$out/obj/libbasic.o"
# Undefined symbols are an error even with -shared unless they are to be imported.
try link-clang-import-dynamic $llvm/clang $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libbasic-b.so" "$out/obj/libbasic.o"
try link-clang-experimental-pic $llvm/clang $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--experimental-pic \
  -Wl,--shared-memory -Wl,--max-memory=4294967296 -o "$out/obj/libbasic-c.so" "$out/obj/libbasic.o"
side_flags=
if [ ! -f "$out/obj/libbasic-b.so" ] && [ -f "$out/obj/libbasic-c.so" ]; then side_flags="-Wl,--experimental-pic"; fi
side0() { $llvm/clang $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,-Bsymbolic $side_flags -Wl,--shared-memory -Wl,--max-memory=4294967296 $side_exports "$@"; }
side() { side0 "$@" "$rt"; }
echo "side link: clang -shared -nostdlib -pthread --no-entry $side_flags --shared-memory --max-memory=4GiB" | tee -a "$log"
try hidden-visibility side -o "$out/obj/libbasic-hidden.so" "$out/obj/libbasic-hidden.o"
try bsymbolic side -o "$out/obj/libbasic-bsymbolic.so" "$out/obj/libbasic.o" -Wl,-Bsymbolic

note "side modules"
try libbasic side -o "$out/lib/libbasic.so" "$out/obj/libbasic.o"
try libdep.o pic -c "$c/libdep.c" -o "$out/obj/libdep.o"
try libdep.so side -o "$out/lib/libdep.so" "$out/obj/libdep.o"
pic -c "$c/libuse.c" -o "$out/obj/libuse.o"
# Linked against libdep.so: wasm-ld records it as needed; the run path tells
# the loader to look next to libuse.so.
try libuse.so side -o "$out/lib/libuse.so" "$out/obj/libuse.o" "$out/lib/libdep.so" -Wl,-rpath,'$ORIGIN'
for m in maintls unres sig; do
  pic -c "$c/lib$m.c" -o "$out/obj/lib$m.o"
  try "lib$m.so" side -o "$out/lib/lib$m.so" "$out/obj/lib$m.o"
done

note "side module without -pthread (no atomics, no shared memory)"
$llvm/clang $T -O2 -fPIC -fvisibility=default -c "$c/libdep.c" -o "$out/obj/libdep-nothreads.o"
try nothreads-shared-memory $llvm/clang $T -shared -nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic $side_flags -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libdep-nothreads.so" "$out/obj/libdep-nothreads.o"
try nothreads-plain-memory $llvm/clang $T -shared -nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic $side_flags \
  -o "$out/obj/libdep-nothreads2.so" "$out/obj/libdep-nothreads.o"

note "long double and 128-bit integers (compiler-rt)"
pic -c "$c/libld.c" -o "$out/obj/libld.o"
echo "builtins: $rt" >>"$log"
try libld-imports side0 -o "$out/lib/libld.so" "$out/obj/libld.o"
try libld-static-builtins side -o "$out/lib/libld-rt.so" "$out/obj/libld.o"

note "setjmp in a side module: through Asyncify, or with WebAssembly exceptions"
pic -c "$c/libsj.c" -o "$out/obj/libsj.o"
try libsj-async.so side -o "$out/lib/libsj-async.so" "$out/obj/libsj.o"
sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
pic $sjlj -c "$c/libsj.c" -o "$out/obj/libsj-eh.o"
pic $sjlj -c tools/toolchain/ffmpeg/sjlj.c -o "$out/obj/sjlj-pic.o"
try libsj-eh.so side -o "$out/lib/libsj-eh.so" "$out/obj/libsj-eh.o" "$out/obj/sjlj-pic.o"

note "C++ with the image's libc++ (not position-independent)"
try libcxx.o wali-c++ -O2 -fPIC -fvisibility=default -c "$c/libcxx.cpp" -o "$out/obj/libcxx.o"
try libcxx-static-libcxx $llvm/clang++ $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libcxx-image.so" "$out/obj/libcxx.o" "$sysroot/lib/libc++.a"
try libcxx-imports side0 -o "$out/lib/libcxx-imports.so" "$out/obj/libcxx.o"

note "the bench module: SQLite"
if [ -n "${SQLITE_TARBALL:-}" ] && [ -f "$SQLITE_TARBALL" ]; then
  rm -rf "$out/obj/sqlite"
  mkdir -p "$out/obj/sqlite"
  tar -xzf "$SQLITE_TARBALL" -C "$out/obj/sqlite" --strip-components=1
  sq="-DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -I$out/obj/sqlite"
  [ -f "$out/obj/sqlite3-pic.o" ] || try sqlite-pic wali-cc -O2 -fPIC $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3-pic.o"
  [ -f "$out/obj/sqlite3.o" ] || try sqlite-static wali-cc -O2 $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3.o"
  pic $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench-pic.o"
  wali-cc -O2 $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench.o"
  try libsqlbench.so side -o "$out/lib/libsqlbench.so" "$out/obj/libsqlbench-pic.o" "$out/obj/sqlite3-pic.o"
  try benchmain.wasm wali-cc -O2 -o "$out/benchmain.wasm" "$c/benchmain.c" "$out/obj/libsqlbench.o" "$out/obj/sqlite3.o"
else
  echo "SQLITE_TARBALL not set: no bench module" | tee -a "$log"
fi

# --- the libc ---------------------------------------------------------------------
# dlstubs LIBC: the libc archive with h5dl.c in place of wali-musl's stubs.
dlstubs() {
  $llvm/llvm-ar d "$1" dlopen.o __dlsym.o dlsym.o dlclose.o dlerror.o dladdr.o dlinfo.o &&
    $llvm/llvm-ar rs "$1" "$out/obj/h5dl.o"
}
# wholeable LIBC: drops the members that cannot be linked whole (found by
# trial), listing them in LIBC.removed.
wholeable() {
  : >"$1.removed"
  for _ in $(seq 1 40); do
    # Without the default libc behind it: a member that needs one left out has to go too.
    if wali-cc -O2 -nostdlib -o "$out/obj/whole-try.wasm" "$sysroot/lib/crt1-command.o" "$c/empty.c" \
      -Wl,--export-dynamic -Wl,--whole-archive "$1" -Wl,--no-whole-archive "$rt" 2>"$out/obj/whole-try.err"; then
      return 0
    fi
    bad=$(grep -o "$(basename "$1")([^)]*)" "$out/obj/whole-try.err" | sed 's/.*(\(.*\))/\1/' | sort -u)
    [ -n "$bad" ] || { cat "$out/obj/whole-try.err" >>"$log"; return 1; }
    echo $bad >>"$1.removed"
    # shellcheck disable=SC2086
    $llvm/llvm-ar d "$1" $bad
  done
  return 1
}
note "libc with dlopen (h5dl.c in place of the stubs)"
wali-cc -O2 -I"$c" -c "$c/h5dl.c" -o "$out/obj/h5dl.o"
mkdir -p "$out/sysroot-dl" "$out/sysroot-whole"
cp "$sysroot/lib/libc.a" "$out/sysroot-dl/libc.a"
$llvm/llvm-ar t "$out/sysroot-dl/libc.a" | grep -E '^(dl|__dl)' >"$out/probe/libc-dl-members.txt"
try libc-dl dlstubs "$out/sysroot-dl/libc.a"
cp "$out/sysroot-dl/libc.a" "$out/sysroot-whole/libc.a"
try libc-whole wholeable "$out/sysroot-whole/libc.a"
cat "$out/sysroot-whole/libc.a.removed" >>"$log"

note "libc rebuilt with default visibility (public symbols exportable)"
if [ -f "$out/libc-vis/libc-ld.a" ] || try libc-vis sh "$here/build-libc.sh" "$out/libc-vis"; then
  mkdir -p "$out/sysroot-vis"
  cp "$out/libc-vis/libc-ld.a" "$out/sysroot-vis/libc.a"
  try libc-vis-dl dlstubs "$out/sysroot-vis/libc.a"
  # Exported, every public function is kept, and with it references a program
  # never reaches (c/libc-gaps.c); without them, whole-archive linking fails.
  wali-cc -O2 -c "$c/libc-gaps.c" -o "$out/obj/libc-gaps.o"
  try libc-vis-gaps $llvm/llvm-ar rs "$out/sysroot-vis/libc.a" "$out/obj/libc-gaps.o"
  try libc-vis-whole wholeable "$out/sysroot-vis/libc.a"
  echo "removed from the default-visibility libc: $(cat "$out/sysroot-vis/libc.a.removed")" | tee -a "$log"
  # The same static program against both: does default visibility change it?
  wali-cc -O2 -o "$out/obj/hello-image.wasm" tests/programs/musl/hello.c
  wali-cc -O2 -L"$out/libc-vis" -o "$out/obj/hello-vis.wasm" tests/programs/musl/hello.c
  try hello-same-bytes cmp "$out/obj/hello-image.wasm" "$out/obj/hello-vis.wasm"
  for v in image vis; do
    $llvm/llvm-strip --strip-all --keep-section=target_features -o "$out/obj/hello-$v-stripped.wasm" "$out/obj/hello-$v.wasm"
  done
  try hello-same-code cmp "$out/obj/hello-image-stripped.wasm" "$out/obj/hello-vis-stripped.wasm"
fi

# --- the main program ---------------------------------------------------------------
note "main program: dltest"
main() { # out sysroot extra...
  o=$1 s=$2
  shift 2
  wali-cc -O2 -fvisibility=default -I"$c" -o "$o" "$c/dltest.c" -Wl,--export-dynamic -Wl,--growable-table \
    -Wl,--whole-archive "$s/libc.a" -Wl,--no-whole-archive "$@"
}
try dltest-plain wali-cc -O2 -I"$c" -o "$out/obj/dltest-plain.wasm" "$c/dltest.c" -L"$out/sysroot-dl"
try dltest-export-dynamic wali-cc -O2 -fvisibility=default -I"$c" -o "$out/obj/dltest-dynamic.wasm" "$c/dltest.c" \
  -L"$out/sysroot-dl" -Wl,--export-dynamic -Wl,--growable-table
try dltest-export-all main "$out/obj/dltest-exportall.wasm" "$out/sysroot-whole" -Wl,--export-all
if [ -f "$out/sysroot-vis/libc.a" ]; then
  try dltest-vis main "$out/dltest.wasm" "$out/sysroot-vis"
else
  cp "$out/obj/dltest-exportall.wasm" "$out/dltest.wasm"
fi
try dltest-pie wali-cc -O2 -fPIC -I"$c" -o "$out/obj/dltest-pie.wasm" "$c/dltest.c" -L"$out/sysroot-dl" -Wl,-pie \
  -Wl,--export-dynamic
ls -l "$out"/*.wasm "$out"/obj/*.wasm "$out"/lib/*.so | tee -a "$log"
note "done"
