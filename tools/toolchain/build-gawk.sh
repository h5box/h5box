#!/bin/sh
# Builds GNU awk for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-gawk.sh [out-dir]
#   node tools/prepare-wasm.mjs out/gawk/gawk.wasm demo/apps/gawk.wasm -O
#
# out-dir (default: out/gawk) receives gawk.wasm (not yet prepared: system()
# and pipes fork) and the logs. GAWK_VERSION and GAWK_SHA256 select another
# release. No dynamic extensions (no dlopen), no readline (the debugger's
# line editing), no MPFR (-M).
set -eu

version=${GAWK_VERSION:-5.4.2}
sha256=${GAWK_SHA256:-b95e4909533b5f988c6b5e5539b3b3ddf76e7d7df02ca2e5b5b7d6f62db78e6a}
out=${1:-out/gawk}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/gawk/gawk-$version.tar.xz" "$sha256")
configure_gnu "$build" --disable-extensions --without-readline --without-mpfr
make_gnu "$build"
cp "$build/gawk" "$out/gawk.wasm"
echo "gawk $version: $out/gawk.wasm ($(wc -c <"$out/gawk.wasm") bytes, $(($(date +%s) - start)) s)"
