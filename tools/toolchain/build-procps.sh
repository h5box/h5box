#!/bin/sh
# Builds procps-ng for h5box: ps, pgrep (also pkill by that name), free and
# uptime, which read /proc. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-procps.sh [out-dir]
#   for p in ps pgrep free uptime; do node tools/prepare-wasm.mjs out/procps/$p.wasm demo/apps/$p.wasm -O; done
#
# out-dir (default: out/procps) receives the programs and the logs.
# PROCPS_VERSION and PROCPS_SHA256 select another release. Static libproc2,
# no NLS, no systemd or elogind (sessions come from utmp, which a box does not
# keep). top, watch and slabtop need ncurses and are left out (BusyBox has top
# and watch).
set -eu

version=${PROCPS_VERSION:-4.0.7}
sha256=${PROCPS_SHA256:-9d2021f47a4501c667862c9942a92d1953694b21d11bcd1702e83eb594e3d67d}
out=${1:-out/procps}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://downloads.sourceforge.net/project/procps-ng/Production/procps-ng-$version.tar.xz" "$sha256")
configure_gnu "$build" --disable-shared --without-ncurses --without-systemd --without-elogind --disable-kill \
  --disable-pidwait
make_gnu "$build" src/ps/pscommand src/pgrep src/free src/uptime
cp "$build/src/ps/pscommand" "$out/ps.wasm"
for p in pgrep free uptime; do cp "$build/src/$p" "$out/$p.wasm"; done
echo "procps-ng $version: $(cd "$out" && wc -c ps.wasm pgrep.wasm free.wasm uptime.wasm | tr '\n' ' ')$(($(date +%s) - start)) s"
