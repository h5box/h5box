#!/bin/sh
# Builds less for h5box, on the ncurses of build-ncurses.sh (run first if its
# library is not there). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-less.sh [out-dir]
#   node tools/prepare-wasm.mjs out/less/less.wasm demo/apps/less.wasm -O
#
# out-dir (default: out/less) receives less.wasm and the logs. LESS_VERSION
# and LESS_SHA256 select another release. Patterns are POSIX regular
# expressions (musl's). It reads the terminal's description from the terminfo
# database that build-ncurses.sh makes (terminfo.tar.gz).
set -eu

version=${LESS_VERSION:-710}
sha256=${LESS_SHA256:-d1008fb78dcae1323ddab664bcb352a61f022b1b131bd8018548e021d975ec7a}
out=${1:-out/less}
. "$(dirname "$0")/gnu.sh"
ncurses=${NCURSES_PREFIX:-$(ls -d "$src"/ncurses-*-wali 2>/dev/null | tail -1)}
if [ ! -f "$ncurses/lib/libncursesw.a" ]; then
  "$here/build-ncurses.sh" "$out/../ncurses"
  ncurses=$(ls -d "$src"/ncurses-*-wali | tail -1)
fi

start=$(date +%s)
build=$(unpack "https://www.greenwoodsoftware.com/less/less-$version.tar.gz" "$sha256")
configure_gnu "$build" --with-regex=posix --with-editor=vi CPPFLAGS="-I$ncurses/include" LDFLAGS="-L$ncurses/lib" \
  LIBS=-lncursesw
make_gnu "$build" less
cp "$build/less" "$out/less.wasm"
echo "less $version: $out/less.wasm ($(wc -c <"$out/less.wasm") bytes, $(($(date +%s) - start)) s)"
