#!/bin/sh
# Builds the dynamic-loading prototype (docs/dynamic-loading.md): the main
# test program and the side modules, with the toolchain image's own support
# (h5box-toolchain:w12 and later: wali-cc -shared and -rdynamic, a libc with
# dlopen). The toolchain's checks are tools/toolchain/check-dl.py. Runs in
# the C toolchain image, from the repository root:
#
#   SQLITE_TARBALL=/work/src/sqlite-autoconf-3540100.tar.gz H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:w12 \
#     tools/toolchain/run.sh prototypes/dynamic-loading/build.sh [out-dir]
#
# out-dir (default prototypes/dynamic-loading/out) receives:
#   dltest.wasm, benchmain.wasm         main programs (not yet prepared)
#   lib/*.so                            side modules (not yet prepared)
#   build.log                           every command, its output, ok/FAILED
# Nothing here is used by the product; prepare.mjs and run.ts take it on.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/out}
mkdir -p "$out/lib" "$out/obj"
out=$(cd "$out" && pwd)
log="$out/build.log"
: >"$log"
c="$here/c"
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
pic() { wali-cc -O2 -fPIC "$@"; }
side() { wali-cc -shared "$@"; }

for m in basic dep maintls unres sig ld sj; do
  try "lib$m.o" pic -c "$c/lib$m.c" -o "$out/obj/lib$m.o"
done
pic -c "$c/libuse.c" -o "$out/obj/libuse.o"
for m in basic dep unres sig; do
  try "lib$m.so" side -o "$out/lib/lib$m.so" "$out/obj/lib$m.o"
done
# Linked against libdep.so: wasm-ld records it as needed; the run path tells
# the loader to look next to libuse.so.
try libuse.so side -o "$out/lib/libuse.so" "$out/obj/libuse.o" "$out/lib/libdep.so" -Wl,-rpath,'$ORIGIN'
# Fails to link (a TLS variable of the main program); run.ts skips its case.
try "libmaintls.so (fails: the program's TLS)" side -o "$out/lib/libmaintls.so" "$out/obj/libmaintls.o"
# long double and __int128 with compiler-rt in the module (wali-cc -shared links
# it), and without it: then the module imports it, and dlopen() fails.
try libld-rt.so side -o "$out/lib/libld-rt.so" "$out/obj/libld.o"
try libld.so /opt/llvm/bin/clang --target=wasm32-unknown-linux-muslwali -shared -nostdlib -pthread -Wl,--no-entry \
  -Wl,--unresolved-symbols=import-dynamic -Wl,-Bsymbolic -Wl,--shared-memory -Wl,--max-memory=4294967296 \
  -Wl,--export-if-defined=__wasm_call_ctors -o "$out/lib/libld.so" "$out/obj/libld.o"

# setjmp in a side module: through Asyncify (prepare.mjs side-async), or with
# WebAssembly exceptions (sjlj.c, as libvpx).
try libsj-async.so side -o "$out/lib/libsj-async.so" "$out/obj/libsj.o"
sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
pic $sjlj -c "$c/libsj.c" -o "$out/obj/libsj-eh.o"
pic $sjlj -c tools/toolchain/ffmpeg/sjlj.c -o "$out/obj/sjlj-pic.o"
try libsj-eh.so side -o "$out/lib/libsj-eh.so" "$out/obj/libsj-eh.o" "$out/obj/sjlj-pic.o"

# C++: the image's position-independent libc++ linked in; without it (its
# symbols are then imports nobody has); as libc++.so that another module needs.
try libcxx.o wali-c++ -O2 -fPIC -c "$c/libcxx.cpp" -o "$out/obj/libcxx.o"
try libcxx.so wali-c++ -shared -o "$out/lib/libcxx.so" "$out/obj/libcxx.o"
try libcxx-imports.so wali-c++ -shared -nostdlib++ -o "$out/lib/libcxx-imports.so" "$out/obj/libcxx.o"
try libc++.so wali-c++ -shared -o "$out/lib/libc++.so" -Wl,--whole-archive /opt/wali/sysroot/lib/pic/libc++.a -Wl,--no-whole-archive
try libcxx-dyn.so wali-c++ -shared -nostdlib++ -o "$out/lib/libcxx-dyn.so" "$out/obj/libcxx.o" "$out/lib/libc++.so" -Wl,-rpath,'$ORIGIN'

# The bench module: SQLite, as a side module and linked into a program.
if [ -n "${SQLITE_TARBALL:-}" ] && [ -f "$SQLITE_TARBALL" ]; then
  rm -rf "$out/obj/sqlite"
  mkdir -p "$out/obj/sqlite"
  tar -xzf "$SQLITE_TARBALL" -C "$out/obj/sqlite" --strip-components=1
  sq="-DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -I$out/obj/sqlite"
  # Hidden, as when the bench was measured: SQLite's functions stay inside the module.
  try sqlite-pic pic -fvisibility=hidden $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3-pic.o"
  try sqlite-static wali-cc -O2 $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3.o"
  pic $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench-pic.o"
  wali-cc -O2 $sq -c "$c/libsqlbench.c" -o "$out/obj/libsqlbench.o"
  try libsqlbench.so side -o "$out/lib/libsqlbench.so" "$out/obj/libsqlbench-pic.o" "$out/obj/sqlite3-pic.o"
  try benchmain.wasm wali-cc -O2 -o "$out/benchmain.wasm" "$c/benchmain.c" "$out/obj/libsqlbench.o" "$out/obj/sqlite3.o"
else
  echo "SQLITE_TARBALL not set: no bench module" | tee -a "$log"
fi

# The main program: its own symbols with default visibility, linked to load libraries.
try dltest.wasm wali-cc -O2 -fvisibility=default -rdynamic -o "$out/dltest.wasm" "$c/dltest.c"
ls -l "$out"/*.wasm "$out"/lib/*.so | tee -a "$log"
