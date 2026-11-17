#!/bin/sh
# Builds GNU patch for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-patch.sh [out-dir]
#   node tools/prepare-wasm.mjs out/patch/patch.wasm demo/apps/patch.wasm -O
#
# out-dir (default: out/patch) receives patch.wasm (not yet prepared) and the
# logs. PATCH_VERSION and PATCH_SHA256 select another release. No extended
# attributes.
set -eu

version=${PATCH_VERSION:-2.8.1}
sha256=${PATCH_SHA256:-3240c7959c5347c8ed347e3c4201c0337bf4240d5cf09d68889e58eeaba30e17}
out=${1:-out/patch}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/patch/patch-$version.tar.xz" "$sha256")
configure_gnu "$build" --disable-xattr
make_gnu "$build"
cp "$build/src/patch" "$out/patch.wasm"
echo "patch $version: $out/patch.wasm ($(wc -c <"$out/patch.wasm") bytes, $(($(date +%s) - start)) s)"
