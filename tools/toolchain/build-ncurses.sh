#!/bin/sh
# Builds ncurses for h5box: the static library that less (and other
# full-screen programs) link, tput, and a small terminfo database. Runs inside
# the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-ncurses.sh [out-dir]
#   node tools/prepare-wasm.mjs out/ncurses/tput.wasm demo/apps/tput.wasm -O
#   cp out/ncurses/terminfo.tar.gz demo/apps/
#
# out-dir (default: out/ncurses) receives tput.wasm, terminfo.tar.gz
# (usr/share/terminfo: the terminals below, compiled with a tic built for the
# build machine from the same sources) and the logs. The library and headers
# stay in $NCURSES_PREFIX (default $USERLAND_SRC/ncurses-<version>-wali),
# where build-less.sh finds them. NCURSES_VERSION and NCURSES_SHA256 select
# another release. Wide characters, no C++ or Ada bindings, no shared
# libraries; the database is looked for in /usr/share/terminfo, /etc/terminfo
# and /lib/terminfo, as on Debian.
set -eu

version=${NCURSES_VERSION:-6.6}
sha256=${NCURSES_SHA256:-355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11}
terminals=ansi,dumb,linux,screen,screen-256color,tmux,tmux-256color,vt100,vt102,vt220,xterm,xterm-color,xterm-256color
out=${1:-out/ncurses}
. "$(dirname "$0")/gnu.sh"
prefix=${NCURSES_PREFIX:-$src/ncurses-$version-wali}

start=$(date +%s)
build=$(unpack "$mirror/ncurses/ncurses-$version.tar.gz" "$sha256")
# tic for the build machine, from a copy of the sources.
native="$build-native"
rm -rf "$native"
cp -a "$build" "$native"
if ! (cd "$native" && CC=gcc CFLAGS=-O2 ./configure --without-ada --without-cxx-binding --without-manpages \
  --without-tests --without-debug --disable-db-install --enable-widec && make -j"$jobs" -C ncurses &&
  make -j"$jobs" -C progs tic) >"$out/build-native.log" 2>&1; then
  tail -30 "$out/build-native.log" >&2
  exit 1
fi
terminfo=$(mktemp -d)
mkdir -p "$terminfo/usr/share/terminfo"
"$native/progs/tic" -x -o "$terminfo/usr/share/terminfo" -e "$terminals" "$build/misc/terminfo.src"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$terminfo" -cf - usr | gzip -n9 >"$out/terminfo.tar.gz"
rm -rf "$terminfo" "$native"

configure_gnu "$build" --prefix="$prefix" --with-build-cc=gcc --without-shared --without-cxx-binding \
  --without-ada --without-manpages --without-tests --without-debug --disable-db-install --disable-stripping \
  --enable-widec --enable-overwrite --with-default-terminfo-dir=/usr/share/terminfo \
  --with-terminfo-dirs=/usr/share/terminfo:/etc/terminfo:/lib/terminfo
make_gnu "$build"
make -C "$build" install.libs install.includes >"$out/install.log" 2>&1
cp "$build/progs/tput" "$out/tput.wasm"
echo "ncurses $version: $out/tput.wasm ($(wc -c <"$out/tput.wasm") bytes), terminfo.tar.gz ($(wc -c <"$out/terminfo.tar.gz") bytes), $(($(date +%s) - start)) s"
