#!/bin/sh
# wali-musl as the image builds it (tools/toolchain/Dockerfile: the pinned
# commit and patches/wali-musl-*.patch), but with -fvisibility=default: clang's
# WebAssembly driver compiles with hidden visibility unless told otherwise,
# so the image's libc.a has every public function hidden and a program linked
# --export-dynamic exports none of them. musl marks its internal symbols
# hidden itself. libc-ld.a is the same with long double formatting (below). Usage:
#   sh prototypes/dynamic-loading/build-libc.sh <out-dir>      -> <out-dir>/libc.a
set -eu
out=$1
mkdir -p "$out"
out=$(cd "$out" && pwd)
src=/tmp/wali-musl-vis
rm -rf "$src"
if [ -n "${WALI_MUSL_TARBALL:-}" ]; then
  # A tar of the same commit (git archive), where the container cannot reach GitHub.
  mkdir -p "$src"
  tar -xzf "$WALI_MUSL_TARBALL" -C "$src"
  cd "$src"
  git init --quiet && git add -A >/dev/null
else
  git clone --quiet https://github.com/arjunr2/wali-musl "$src"
  cd "$src"
  git checkout --quiet --detach 243ec00c3ffb910375db487d7eb24ea76d1e2c9f
fi
for p in /work/tools/toolchain/patches/wali-musl-*.patch; do git apply "$p"; done
printf '%s\n' \
  'SHARED_LIBS =' \
  'COMPILER_BIN = /opt/llvm/bin' \
  'AR = $(COMPILER_BIN)/$(CROSS_COMPILE)ar' \
  'RANLIB = $(COMPILER_BIN)/$(CROSS_COMPILE)ranlib' \
  'CC = $(COMPILER_BIN)/clang' \
  'ARCH = wasm32' \
  'CROSS_COMPILE = llvm-' \
  "prefix = $out/prefix" \
  "bindir = $out/prefix/bin" \
  >config.mak
# First as the image does (a control: it should equal the image's libc.a), then with default visibility.
make -j"${JOBS:-16}" lib/libc.a >/dev/null
cp lib/libc.a "$out/libc-control.a"
if cmp -s "$out/libc-control.a" /opt/wali/sysroot/lib/libc.a; then echo "control libc.a: same bytes as the image's"; else echo "control libc.a: differs from the image's"; fi
rm -rf obj lib
make -j"${JOBS:-16}" CFLAGS="--target=wasm32-linux-muslwali -mbulk-memory -matomics -fvisibility=default" lib/libc.a >/dev/null
cp lib/libc.a "$out/libc.a"
# And with long double in printf, scanf and strtold: wali-musl leaves it out (they abort) unless
# __wali_printscan_enable_long_double is defined (include/private/printscan.h). numpy needs it.
rm -rf obj lib
make -j"${JOBS:-16}" CFLAGS="--target=wasm32-linux-muslwali -mbulk-memory -matomics -fvisibility=default -D__wali_printscan_enable_long_double" \
  lib/libc.a >/dev/null
cp lib/libc.a "$out/libc-ld.a"
cd /
rm -rf "$src"
ls -l "$out/libc.a" "$out/libc-ld.a"
