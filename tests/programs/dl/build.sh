#!/bin/sh
# SPDX-License-Identifier: Apache-2.0 OR MIT
# Builds the dynamic-loading test program and its libraries
# (tests/integration/dl.test.ts). From the repository root, in four steps:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:d7l tools/toolchain/run.sh \
#     env SQLITE_TARBALL=/work/<dir>/sqlite-autoconf-3540100.tar.gz sh tests/programs/dl/build.sh out/dl c
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
#     tools/toolchain/run.sh sh tests/programs/dl/build.sh out/dl rust
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:d6x tools/toolchain/run.sh sh tests/programs/dl/build.sh out/dl reg64
#   sh tests/programs/dl/build.sh out/dl prepare        # on the host, with Node: tools/prepare-wasm.mjs
#
# c, rust and reg64 write the linked files to <out>; prepare writes the prepared
# ones to tests/programs/bin/dl/ (dltest.wasm, *.so and dlcap-reg64.wasm, the
# program of a libc whose registry has 64 entries: dlcap.c; committed). A subdirectory:
# tools/mkrootfs.mjs puts the programs of tests/programs/bin itself into every
# image, and these are for the tests alone, which put them into their box.
set -eu
out=$1
step=$2
src=tests/programs/dl
mkdir -p "$out/obj"

case "$step" in
c)
  pic() { wali-cc -O2 -fPIC "$@"; }
  side() { wali-cc -shared "$@"; }
  for m in basic dep unres sig ld orda ordb slow dupa dupb dupk align; do
    f=lib$m
    pic -c "$src/$f.c" -o "$out/obj/$f.o"
    side -o "$out/$f.so" "$out/obj/$f.o"
  done
  pic -c "$src/libuse.c" -o "$out/obj/libuse.o"
  side -o "$out/libuse.so" "$out/obj/libuse.o" "$out/libdep.so" -Wl,-rpath,'$ORIGIN'
  pic -c "$src/libordc.c" -o "$out/obj/libordc.o"
  side -o "$out/libordc.so" "$out/obj/libordc.o" "$out/libordb.so" -Wl,-rpath,'$ORIGIN'
  pic -c "$src/libdupi.c" -o "$out/obj/libdupi.o"
  side -o "$out/libdupi.so" "$out/obj/libdupi.o" "$out/libdupb.so" -Wl,-rpath,'$ORIGIN'
  for v in 1 2; do
    pic -DVER=$v -c "$src/libver.c" -o "$out/obj/libver$v.o"
    side -o "$out/libver$v.so" "$out/obj/libver$v.o"
  done
  # setjmp in a library: WebAssembly exceptions (the default), or the runtime's
  # setjmp, which needs the library to go through Asyncify (prepare: --side-asyncify).
  sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
  pic $sjlj -c "$src/libsj.c" -o "$out/obj/libsj-eh.o"
  pic $sjlj -c tools/toolchain/ffmpeg/sjlj.c -o "$out/obj/sjlj-pic.o"
  side -o "$out/libsj-eh.so" "$out/obj/libsj-eh.o" "$out/obj/sjlj-pic.o"
  pic -c "$src/libsj.c" -o "$out/obj/libsj-async.o"
  side -o "$out/libsj-async.so" "$out/obj/libsj-async.o"
  # C++ with the toolchain's position-independent libc++, and without it.
  wali-c++ -O2 -fPIC -c "$src/libcxx.cpp" -o "$out/obj/libcxx.o"
  wali-c++ -shared -o "$out/libcxx.so" "$out/obj/libcxx.o"
  wali-c++ -shared -nostdlib++ -o "$out/libcxx-imports.so" "$out/obj/libcxx.o"
  # SQLite, its own functions hidden: a library of some size.
  rm -rf "$out/obj/sqlite"
  mkdir -p "$out/obj/sqlite"
  tar -xzf "$SQLITE_TARBALL" -C "$out/obj/sqlite" --strip-components=1
  sq="-DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -I$out/obj/sqlite"
  pic -fvisibility=hidden $sq -c "$out/obj/sqlite/sqlite3.c" -o "$out/obj/sqlite3.o"
  pic $sq -c "$src/libsqlite.c" -o "$out/obj/libsqlite.o"
  side -o "$out/libsqlite.so" "$out/obj/libsqlite.o" "$out/obj/sqlite3.o"
  # The program: its own symbols with default visibility, linked to load libraries.
  wali-cc -O2 -fvisibility=default -rdynamic -o "$out/dltest.wasm" "$src/dltest.c"
  ls -l "$out"/*.so "$out"/*.wasm
  ;;
rust)
  rm -rf "$out/obj/rust"
  cp -r "$src/rust" "$out/obj/rust"
  t=wasm32-wali-linux-musl-side
  (cd "$out/obj/rust" && cargo build --release --target $t -Zbuild-std=std,panic_abort -j 16)
  cp "$out/obj/rust/target/$t/release/dlprobe.wasm" "$out/librsprobe.so"
  ls -l "$out/librsprobe.so"
  ;;
reg64)
  wali-cc -O2 -Wl,--export=__h5box_dl_registry -Wl,--growable-table -o "$out/dlcap-reg64.wasm" "$src/dlcap.c"
  ls -l "$out/dlcap-reg64.wasm"
  ;;
prepare)
  bin=tests/programs/bin
  mkdir -p "$bin/dl"
  node tools/prepare-wasm.mjs "$out/dltest.wasm" "$bin/dl/dltest.wasm" -O
  if [ -f "$out/dlcap-reg64.wasm" ]; then node tools/prepare-wasm.mjs "$out/dlcap-reg64.wasm" "$bin/dl/dlcap-reg64.wasm" -O; fi
  for f in "$out"/*.so; do
    n=$(basename "$f")
    case "$n" in
    libsj-async.so) node tools/prepare-wasm.mjs "$f" "$bin/dl/$n" -O --side-asyncify ;;
    *) node tools/prepare-wasm.mjs "$f" "$bin/dl/$n" -O ;;
    esac
  done
  ;;
*)
  echo "usage: build.sh <out> c|rust|reg64|prepare" >&2
  exit 2
  ;;
esac
