#!/bin/sh
# SPDX-License-Identifier: Apache-2.0 OR MIT
# Builds the C++ exception programs (tests/integration/cxx.test.ts, the
# browser step tests/e2e/steps/79-cxx.mjs): cxxexc (static, with clib.c),
# cxxdl (-rdynamic) and its libraries libcxa.so, libcxb.so. From the
# repository root, in two steps:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:d6x tools/toolchain/run.sh sh tests/programs/cxx/build.sh out/cxx c
#   sh tests/programs/cxx/build.sh out/cxx prepare        # on the host, with Node: tools/prepare-wasm.mjs
#
# c writes the linked files to <out>; prepare writes the prepared ones to
# tests/programs/bin/cxx/ (committed; not in the root filesystem images: the
# tests put them into their box).
set -eu
out=$1
step=$2
src=tests/programs/cxx
mkdir -p "$out/obj"

case "$step" in
c)
  eh=-fwasm-exceptions
  wali-cc -O2 -c "$src/clib.c" -o "$out/obj/clib.o"
  wali-c++ -O2 $eh -c "$src/cxxexc.cpp" -o "$out/obj/cxxexc.o"
  wali-c++ $eh -o "$out/cxxexc.wasm" "$out/obj/cxxexc.o" "$out/obj/clib.o"
  for l in cxa cxb; do wali-c++ -O2 -fPIC $eh -c "$src/lib$l.cpp" -o "$out/obj/lib$l.o"; done
  wali-c++ $eh -shared -o "$out/libcxa.so" "$out/obj/libcxa.o"
  wali-c++ $eh -shared -o "$out/libcxb.so" "$out/obj/libcxb.o" "$out/libcxa.so" -Wl,-rpath,'$ORIGIN'
  wali-c++ -O2 $eh -fvisibility=default -rdynamic -o "$out/cxxdl.wasm" "$src/cxxdl.cpp"
  ls -l "$out"/*.so "$out"/*.wasm
  ;;
prepare)
  bin=tests/programs/bin/cxx
  mkdir -p "$bin"
  for f in "$out"/*.wasm "$out"/*.so; do node tools/prepare-wasm.mjs "$f" "$bin/$(basename "$f")" -O; done
  ;;
*)
  echo "usage: build.sh <out> c|prepare" >&2
  exit 2
  ;;
esac
