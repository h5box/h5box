#!/bin/sh
# Builds GNU diffutils (diff, cmp, diff3, sdiff) for h5box. Runs inside the
# toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-diffutils.sh [out-dir]
#   for p in diff cmp diff3 sdiff; do node tools/prepare-wasm.mjs out/diffutils/$p.wasm demo/apps/$p.wasm -O; done
#
# out-dir (default: out/diffutils) receives the four programs (not yet
# prepared: diff3 and sdiff run diff, diff -l runs pr) and the logs.
# DIFFUTILS_VERSION and DIFFUTILS_SHA256 select another release.
set -eu

version=${DIFFUTILS_VERSION:-3.12}
sha256=${DIFFUTILS_SHA256:-7c8b7f9fc8609141fdea9cece85249d308624391ff61dedaf528fcb337727dfd}
out=${1:-out/diffutils}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/diffutils/diffutils-$version.tar.xz" "$sha256")
configure_gnu "$build"
make_gnu "$build"
for p in diff cmp diff3 sdiff; do cp "$build/src/$p" "$out/$p.wasm"; done
echo "diffutils $version: $(cd "$out" && wc -c diff.wasm cmp.wasm diff3.wasm sdiff.wasm | tr '\n' ' ')$(($(date +%s) - start)) s"
