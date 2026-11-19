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
# bulk memory, which a module sharing the main program's memory needs).
pic() { wali-cc -O2 -fPIC "$@"; }

note "side module: how the driver links -shared"
try driver-shared $llvm/clang $T -shared -fPIC -### -o "$out/obj/x.so" "$c/libdep.c"
$llvm/clang $T -shared -fPIC -### -o "$out/obj/x.so" "$c/libdep.c" >"$out/probe/driver-shared.txt" 2>&1

pic -c "$c/libbasic.c" -o "$out/obj/libbasic.o"
# Three ways to link a side module; the first that works is used below.
try link-wali-cc-shared wali-cc -shared -o "$out/obj/libbasic-a.so" "$out/obj/libbasic.o"
try link-clang-nostdlib $llvm/clang $T -shared -nostdlib -pthread -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libbasic-b.so" "$out/obj/libbasic.o"
try link-clang-experimental-pic $llvm/clang $T -shared -nostdlib -pthread -Wl,--experimental-pic \
  -Wl,--shared-memory -Wl,--max-memory=4294967296 -o "$out/obj/libbasic-c.so" "$out/obj/libbasic.o"
side_flags=
if [ -f "$out/obj/libbasic-c.so" ]; then side_flags="-Wl,--experimental-pic"; fi
if [ -f "$out/obj/libbasic-b.so" ]; then side_flags=; fi
side() { $llvm/clang $T -shared -nostdlib -pthread $side_flags -Wl,--shared-memory -Wl,--max-memory=4294967296 "$@"; }
echo "side link: clang -shared -nostdlib -pthread $side_flags --shared-memory --max-memory=4GiB" | tee -a "$log"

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
$llvm/clang $T -O2 -fPIC -c "$c/libdep.c" -o "$out/obj/libdep-nothreads.o"
try nothreads-shared-memory $llvm/clang $T -shared -nostdlib $side_flags -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/obj/libdep-nothreads.so" "$out/obj/libdep-nothreads.o"
try nothreads-plain-memory $llvm/clang $T -shared -nostdlib $side_flags \
  -o "$out/obj/libdep-nothreads2.so" "$out/obj/libdep-nothreads.o"

note "long double and 128-bit integers (compiler-rt)"
pic -c "$c/libld.c" -o "$out/obj/libld.o"
rt=$($llvm/clang $T -print-libgcc-file-name)
echo "builtins: $rt" >>"$log"
try libld-imports side -o "$out/lib/libld.so" "$out/obj/libld.o"
try libld-static-builtins side -o "$out/lib/libld-rt.so" "$out/obj/libld.o" "$rt"

note "setjmp in a side module: through Asyncify, or with WebAssembly exceptions"
pic -c "$c/libsj.c" -o "$out/obj/libsj.o"
try libsj-async.so side -o "$out/lib/libsj-async.so" "$out/obj/libsj.o"
sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
pic $sjlj -c "$c/libsj.c" -o "$out/obj/libsj-eh.o"
pic $sjlj -c tools/toolchain/ffmpeg/sjlj.c -o "$out/obj/sjlj-pic.o"
try libsj-eh.so side -o "$out/lib/libsj-eh.so" "$out/obj/libsj-eh.o" "$out/obj/sjlj-pic.o"

note "C++"
try libcxx.o wali-c++ -O2 -fPIC -c "$c/libcxx.cpp" -o "$out/obj/libcxx.o"
try libcxx-static-libcxx $llvm/clang++ $T -shared -nostdlib -pthread $side_flags -Wl,--shared-memory \
  -Wl,--max-memory=4294967296 -o "$out/lib/libcxx.so" "$out/obj/libcxx.o" "$sysroot/lib/libc++.a"
try libcxx-imports side -o "$out/lib/libcxx-imports.so" "$out/obj/libcxx.o"
try cxxeh-compile $llvm/clang++ $T -O2 -pthread -fPIC -fwasm-exceptions -c "$c/cxxeh.cpp" -o "$out/obj/cxxeh.o"
try cxxeh-compile-exnref $llvm/clang++ $T -O2 -pthread -fPIC -fwasm-exceptions -mllvm -wasm-use-legacy-eh=false \
  -c "$c/cxxeh.cpp" -o "$out/obj/cxxeh-exnref.o"
try cxxeh-disasm sh -c "$llvm/llvm-objdump -d '$out/obj/cxxeh.o' >'$out/probe/cxxeh.txt'"
try cxxeh-disasm-exnref sh -c "$llvm/llvm-objdump -d '$out/obj/cxxeh-exnref.o' >'$out/probe/cxxeh-exnref.txt'"
try sjlj-disasm sh -c "$llvm/llvm-objdump -d '$out/obj/libsj-eh.o' >'$out/probe/libsj-eh.txt'"

note "the bench module: SQLite"
if [ -n "${SQLITE_TARBALL:-}" ] && [ -f "$SQLITE_TARBALL" ]; then
  rm -rf "$out/obj/sqlite"
  mkdir -p "$out/obj/sqlite"
  tar -xzf "$SQLITE_TARBALL" -C "$out/obj/sqlite" --strip-components=1
  sq="-DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -I$out/obj/sqlite"
  try sqlite-pic wali-cc -O2 -fPIC $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3-pic.o" &
  try sqlite-static wali-cc -O2 $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3.o" &
  wait
  pic $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench-pic.o"
  wali-cc -O2 $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench.o"
  try libsqlbench.so side -o "$out/lib/libsqlbench.so" "$out/obj/libsqlbench-pic.o" "$out/obj/sqlite3-pic.o"
  try benchmain.wasm wali-cc -O2 -o "$out/benchmain.wasm" "$c/benchmain.c" "$out/obj/libsqlbench.o" "$out/obj/sqlite3.o"
else
  echo "SQLITE_TARBALL not set: no bench module" | tee -a "$log"
fi

# --- the main program ---------------------------------------------------------------
note "libc with dlopen (h5dl.c in place of the stubs)"
mkdir -p "$out/sysroot-dl"
cp "$sysroot/lib/libc.a" "$out/sysroot-dl/libc.a"
$llvm/llvm-ar t "$out/sysroot-dl/libc.a" | grep -E '^(dl|__dl)' >"$out/probe/libc-dl-members.txt"
try libc-remove-stubs $llvm/llvm-ar d "$out/sysroot-dl/libc.a" dlopen.o __dlsym.o dlsym.o dlclose.o dlerror.o dladdr.o dlinfo.o
wali-cc -O2 -I"$c" -c "$c/h5dl.c" -o "$out/obj/h5dl.o"
try libc-add-h5dl $llvm/llvm-ar rs "$out/sysroot-dl/libc.a" "$out/obj/h5dl.o"

note "main program: dltest"
main_flags="-L$out/sysroot-dl -Wl,--export-dynamic -Wl,--growable-table"
try dltest-export-sp wali-cc -O2 -I"$c" -o "$out/obj/dltest-sp.wasm" "$c/dltest.c" $main_flags -Wl,--export=__stack_pointer
try dltest wali-cc -O2 -I"$c" -o "$out/dltest.wasm" "$c/dltest.c" $main_flags -Wl,--trace
grep -E 'libc\.a|h5dl' "$log" | tail -3 >"$out/probe/dltest-libc.txt"
try dltest-whole-libc wali-cc -O2 -I"$c" -o "$out/obj/dltest-whole.wasm" "$c/dltest.c" -Wl,--export-dynamic \
  -Wl,--growable-table -Wl,--whole-archive "$out/sysroot-dl/libc.a" -Wl,--no-whole-archive
try dltest-plain wali-cc -O2 -I"$c" -o "$out/obj/dltest-plain.wasm" "$c/dltest.c" -L"$out/sysroot-dl"
try dltest-pie wali-cc -O2 -fPIC -I"$c" -o "$out/obj/dltest-pie.wasm" "$c/dltest.c" -L"$out/sysroot-dl" -Wl,-pie \
  -Wl,--export-dynamic
ls -l "$out"/*.wasm "$out"/obj/*.wasm "$out"/lib/*.so | tee -a "$log"
note "done"
