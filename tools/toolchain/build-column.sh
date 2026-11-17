#!/bin/sh
# Builds column(1) from util-linux for h5box (with its libsmartcols, for -t
# tables and JSON). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-column.sh [out-dir]
#   node tools/prepare-wasm.mjs out/column/column.wasm demo/apps/column.wasm
#
# out-dir (default: out/column) receives column.wasm and the logs.
# UTIL_LINUX_VERSION and UTIL_LINUX_SHA256 select another release. Every other
# util-linux program is left out (BusyBox has many of them).
set -eu

version=${UTIL_LINUX_VERSION:-2.42.4}
sha256=${UTIL_LINUX_SHA256:-fbd62a100ab7bb8746ba0661255c3c48185b1e9021507c624da01fbc696330ec}
out=${1:-out/column}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://cdn.kernel.org/pub/linux/utils/util-linux/v${version%.*}/util-linux-$version.tar.xz" "$sha256")
configure_gnu "$build" --disable-all-programs --enable-libsmartcols --disable-shared \
  --without-python --without-systemd --without-udev --without-ncurses --without-ncursesw --without-tinfo \
  --without-readline --without-cap-ng --without-libmagic --without-btrfs --without-econf --disable-liblastlog2 \
  --disable-poman --disable-asciidoc
# column has no --enable switch of its own and --disable-all-programs leaves it out: its libraries come from
# make, and it is compiled and linked as the Makefile would.
make_gnu "$build" libcommon.la libsmartcols.la libtcolors.la
if ! (cd "$build" && wali-cc -O2 -include config.h -Iinclude -Ilibsmartcols/src -o column text-utils/column.c \
  .libs/libcommon.a .libs/libsmartcols.a .libs/libtcolors.a -lm) >"$out/link.log" 2>&1; then
  cat "$out/link.log" >&2
  exit 1
fi
cp "$build/column" "$out/column.wasm"
echo "column (util-linux $version): $out/column.wasm ($(wc -c <"$out/column.wasm") bytes, $(($(date +%s) - start)) s)"
