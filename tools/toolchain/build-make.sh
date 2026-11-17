#!/bin/sh
# Builds GNU make for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-make.sh [out-dir]
#   node tools/prepare-wasm.mjs out/make/make.wasm demo/apps/make.wasm -O
#
# out-dir (default: out/make) receives make.wasm (not yet prepared) and the
# logs. MAKE_VERSION and MAKE_SHA256 select another release. No Guile, no
# loadable objects (no dlopen).
set -eu

version=${MAKE_VERSION:-4.4.1}
sha256=${MAKE_SHA256:-dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3}
out=${1:-out/make}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/make/make-$version.tar.gz" "$sha256")
configure_gnu "$build" --without-guile --disable-load
make_gnu "$build"
cp "$build/make" "$out/make.wasm"
echo "make $version: $out/make.wasm ($(wc -c <"$out/make.wasm") bytes, $(($(date +%s) - start)) s)"
