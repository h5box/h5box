#!/bin/sh
# Builds tree for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-tree.sh [out-dir]
#   node tools/prepare-wasm.mjs out/tree/tree.wasm demo/apps/tree.wasm
#
# out-dir (default: out/tree) receives tree.wasm and the build log.
# TREE_VERSION and TREE_SHA256 select another release. Its own Makefile, no
# configure.
set -eu

version=${TREE_VERSION:-2.3.2}
sha256=${TREE_SHA256:-6b941dd6cbecfb4d3250700e4d08d8e0c251488981dd4868b90d744234300e21}
out=${1:-out/tree}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://oldmanprogrammer.net/tar/tree/tree-$version.tgz" "$sha256")
make_gnu "$build" tree CC=wali-cc CFLAGS="-O2 -D_LARGEFILE64_SOURCE -D_FILE_OFFSET_BITS=64" LDFLAGS=
cp "$build/tree" "$out/tree.wasm"
echo "tree $version: $out/tree.wasm ($(wc -c <"$out/tree.wasm") bytes, $(($(date +%s) - start)) s)"
