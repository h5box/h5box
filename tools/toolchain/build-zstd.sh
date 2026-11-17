#!/bin/sh
# Builds the zstd program for h5box (also unzstd and zstdcat by the name it is
# started as). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-zstd.sh [out-dir]
#   node tools/prepare-wasm.mjs out/zstd/zstd.wasm demo/apps/zstd.wasm -O
#
# out-dir (default: out/zstd) receives zstd.wasm and the build log.
# ZSTD_VERSION and ZSTD_SHA256 select another release (the same tarball as
# build-node-native.sh). Threads (-T), no zlib, lzma or lz4 formats (gzip,
# xz are programs of their own here).
set -eu

version=${ZSTD_VERSION:-1.5.7}
sha256=${ZSTD_SHA256:-eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3}
out=${1:-out/zstd}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://github.com/facebook/zstd/releases/download/v$version/zstd-$version.tar.gz" "$sha256")
make_gnu "$build/programs" zstd CC=wali-cc AR=llvm-ar MOREFLAGS=-O2 HAVE_ZLIB=0 HAVE_LZMA=0 HAVE_LZ4=0 HAVE_THREAD=1
cp "$build/programs/zstd" "$out/zstd.wasm"
echo "zstd $version: $out/zstd.wasm ($(wc -c <"$out/zstd.wasm") bytes, $(($(date +%s) - start)) s)"
